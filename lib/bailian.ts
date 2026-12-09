// 阿里云百炼（Model Studio）服务端调用封装。
// 文本对话（qwen-plus）与语音识别（qwen3-asr-flash）走 OpenAI 兼容的 /chat/completions；
// 语音合成（qwen-audio-3.1-tts-flash）只支持 DashScope 原生协议。本文件只在服务端运行，绝不导入到客户端。

import { HISTORY_ROUNDS } from "@/lib/persona";

const FALLBACK_BASE_URL =
  "https://ws-m3ke84gn5ht4ujig.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
// 对话模型：优先用响应最快的 qwen-plus-latest（该业务空间实测可用），
// 若空间未开通则自动回落到 qwen-plus，保证始终可用。
const CHAT_MODEL_PRIMARY = (process.env.BAILIAN_CHAT_MODEL ?? "").trim() || "qwen-plus-latest";
const CHAT_MODEL_FALLBACK = "qwen-plus";
// 限制回复长度，显著缩短大模型生成耗时（配合 1~2 句短句人设已足够）。
const CHAT_MAX_TOKENS = 80;
const TTS_MODEL = "qwen-audio-3.1-tts-flash";
const ASR_MODEL = "qwen3-asr-flash";

// 运行期记住真正可用的对话模型，避免每轮都去试错重试（重试会额外增加一次往返延迟）。
let resolvedChatModel = "";

function chatModelCandidates(): string[] {
  if (resolvedChatModel) return [resolvedChatModel];
  return CHAT_MODEL_PRIMARY === CHAT_MODEL_FALLBACK
    ? [CHAT_MODEL_PRIMARY]
    : [CHAT_MODEL_PRIMARY, CHAT_MODEL_FALLBACK];
}

export type ChatTurn = { role: "user" | "assistant"; content: string };

// 高情感语音合成参数：默认语速 1.16（接近真人自然聊天的轻快节奏），
// 并传入亲切温暖的口语情感指令；当用户情绪低落需要安抚时切换到更慢、更温柔的安抚风格。
export type TtsStyle = { rate: number; instruction: string };

export const TTS_STYLE_DEFAULT: TtsStyle = {
  rate: 1.16,
  instruction:
    "请用亲切温暖、口语化的家常语气，像和最亲近的家人打电话闲聊一样自然轻快地说，别像播报。",
};

export const TTS_STYLE_SOOTHING: TtsStyle = {
  rate: 1.02,
  instruction: "请用心疼、轻柔、慢声细语安慰亲人的温柔口吻，语气柔软有温度，慢慢的。",
};

function readEnv() {
  const apiKey = (process.env.BAILIAN_API_KEY ?? "").trim();
  const baseUrl = ((process.env.BAILIAN_BASE_URL ?? "").trim() || FALLBACK_BASE_URL).replace(/\/+$/, "");
  const defaultVoiceId = (process.env.DEFAULT_VOICE_ID ?? "").trim();
  return { apiKey, baseUrl, defaultVoiceId };
}

export function getDefaultVoiceId() {
  return readEnv().defaultVoiceId;
}

// 想（流式）：携人设 + 最近 N 轮历史，开启 stream:true 调最快的 qwen-plus-latest（关闭深度思考），
// 每收到一小段增量就通过 onDelta 回调上抛，让上层能按标点实时切句、并发合成语音，
// 把首字语音延迟压到最低。返回拼接后的完整回复。
export async function generateReplyStream(
  systemPrompt: string,
  history: ChatTurn[],
  userText: string,
  onDelta: (delta: string) => void,
): Promise<string> {
  const { apiKey, baseUrl } = readEnv();
  if (!apiKey) throw new Error("服务器未配置 BAILIAN_API_KEY");

  const messages = [
    { role: "system" as const, content: systemPrompt },
    ...history.slice(-HISTORY_ROUNDS * 2),
    { role: "user" as const, content: userText },
  ];

  // 依次尝试候选模型（首个即最快的 qwen-plus-latest），命中即记住，后续轮次直连不再试错。
  let response: Response | null = null;
  let detail = "";
  for (const model of chatModelCandidates()) {
    const attempt = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.8,
        max_tokens: CHAT_MAX_TOKENS,
        // 关闭深度思考，追求极速首字响应。
        enable_thinking: false,
        stream: true,
      }),
    });
    if (attempt.ok && attempt.body) {
      response = attempt;
      resolvedChatModel = model;
      break;
    }
    detail = await attempt.text().catch(() => "");
  }

  if (!response || !response.body) {
    throw new Error(`百炼对话失败 ${detail.slice(0, 200)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf("\n");
      // OpenAI 兼容的 SSE：有效数据行以 "data:" 开头，结束标记为 [DONE]。
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let parsed: { choices?: Array<{ delta?: { content?: unknown } }> };
      try {
        parsed = JSON.parse(payload) as typeof parsed;
      } catch {
        continue;
      }
      const delta = parsed.choices?.[0]?.delta?.content;
      if (typeof delta === "string" && delta) {
        full += delta;
        onDelta(delta);
      }
    }
  }

  const reply = full.trim();
  if (!reply) throw new Error("百炼未返回有效回复");
  return reply;
}

// 听：把前端录制的音频（data URL）交给 qwen3-asr-flash 识别成文字。
// 前端用 Web Audio API 做 VAD 自动断句录音，这里负责服务端识别（兼容 Safari / 微信）。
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
// 通过 rate（语速）与 instruction（自然语言情感指令）控制高情感表达，随情绪实时变化。
export async function synthesizeSpeech(
  text: string,
  voiceId: string,
  style: TtsStyle = TTS_STYLE_DEFAULT,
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
      input: {
        text,
        voice,
        format: "mp3",
        sample_rate: 24000,
        rate: style.rate,
        instruction: style.instruction,
      },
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
