// 阿里云百炼（Model Studio）服务端调用封装。
// 文本对话（qwen-plus）与语音识别（qwen3-asr-flash）走 OpenAI 兼容的 /chat/completions；
// 语音合成（qwen-audio-3.1-tts-flash）只支持 DashScope 原生协议。本文件只在服务端运行，绝不导入到客户端。

import { HISTORY_ROUNDS } from "@/lib/persona";

const FALLBACK_BASE_URL =
  "https://ws-m3ke84gn5ht4ujig.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
const CHAT_MODEL = "qwen-plus";
const TTS_MODEL = "qwen-audio-3.1-tts-flash";
const ASR_MODEL = "qwen3-asr-flash";

export type ChatTurn = { role: "user" | "assistant"; content: string };

function readEnv() {
  const apiKey = (process.env.BAILIAN_API_KEY ?? "").trim();
  const baseUrl = ((process.env.BAILIAN_BASE_URL ?? "").trim() || FALLBACK_BASE_URL).replace(/\/+$/, "");
  const defaultVoiceId = (process.env.DEFAULT_VOICE_ID ?? "").trim();
  return { apiKey, baseUrl, defaultVoiceId };
}

export function getDefaultVoiceId() {
  return readEnv().defaultVoiceId;
}

// 想：携人设 + 最近 N 轮历史，调 qwen-plus 生成一句 10~25 字的家常回复。
export async function generateReply(
  systemPrompt: string,
  history: ChatTurn[],
  userText: string,
): Promise<string> {
  const { apiKey, baseUrl } = readEnv();
  if (!apiKey) throw new Error("服务器未配置 BAILIAN_API_KEY");

  const messages = [
    { role: "system" as const, content: systemPrompt },
    ...history.slice(-HISTORY_ROUNDS * 2),
    { role: "user" as const, content: userText },
  ];

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: CHAT_MODEL,
      messages,
      temperature: 0.8,
      max_tokens: 64,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`百炼对话失败(${response.status}) ${detail.slice(0, 200)}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const reply = data.choices?.[0]?.message?.content;
  if (typeof reply !== "string" || !reply.trim()) {
    throw new Error("百炼未返回有效回复");
  }
  return reply.trim();
}

// 听：把前端录制的音频（data URL）交给 qwen3-asr-flash 识别成文字。
// 微信内置浏览器不支持 Web Speech API，这里走后端识别作为「按住说话」兜底。
export async function transcribeAudio(audioDataUrl: string): Promise<string> {
  const { apiKey, baseUrl } = readEnv();
  if (!apiKey) throw new Error("服务器未配置 BAILIAN_API_KEY");

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: ASR_MODEL,
      messages: [
        {
          role: "user",
          content: [{ type: "input_audio", input_audio: { data: audioDataUrl } }],
        },
      ],
      asr_options: { enable_itn: false },
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`百炼语音识别失败(${response.status}) ${detail.slice(0, 200)}`);
  }

  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("没有听清，请再说一次");
  }
  return text.trim();
}

// 说：用当前房间音色把文本合成为语音，返回 data URL 可直接给前端播放。
export async function synthesizeSpeech(
  text: string,
  voiceId: string,
): Promise<{ base64: string; mime: string }> {
  const { apiKey, baseUrl, defaultVoiceId } = readEnv();
  if (!apiKey) throw new Error("服务器未配置 BAILIAN_API_KEY");

  const voice = voiceId.trim() || defaultVoiceId;
  if (!voice) throw new Error("服务器未配置 DEFAULT_VOICE_ID");

  // 从兼容地址取出工作空间源站，拼 DashScope 原生 TTS 端点。
  const origin = new URL(baseUrl).origin;

  const response = await fetch(`${origin}/api/v1/services/audio/tts/SpeechSynthesizer`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: TTS_MODEL,
      input: { text, voice, format: "mp3", sample_rate: 24000 },
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`百炼语音合成失败(${response.status}) ${detail.slice(0, 200)}`);
  }

  const data = (await response.json()) as {
    output?: { audio?: { url?: string; data?: string } };
    message?: string;
  };
  const audio = data.output?.audio;

  if (audio?.data) {
    return { base64: audio.data, mime: "audio/mpeg" };
  }
  if (audio?.url) {
    const bin = await fetch(audio.url);
    if (!bin.ok) throw new Error("下载合成音频失败");
    const buffer = Buffer.from(await bin.arrayBuffer());
    return { base64: buffer.toString("base64"), mime: "audio/mpeg" };
  }

  throw new Error(data.message || "百炼语音合成未返回音频");
}
