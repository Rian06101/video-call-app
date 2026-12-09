import { NextResponse } from "next/server";
import {
  generateReplyStream,
  synthesizeSpeech,
  TTS_STYLE_DEFAULT,
  TTS_STYLE_SOOTHING,
  type ChatTurn,
} from "@/lib/bailian";
import { isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { DEFAULT_SYSTEM_PROMPT, HISTORY_ROUNDS } from "@/lib/persona";
import { getSupabaseServer } from "@/lib/supabase/server";
import { INVALID_LINK_MESSAGE } from "@/lib/types";

// 句子切分：遇到这些标点（含中文逗号、顿号）即视为一个短句结束。
const SENTENCE_END = /[。！？!?；;，,、\n]/;
// 长时间没有出现标点时强制切分，保证首句不会无限等待。
const MAX_SENTENCE_CHARS = 30;
// 情绪安抚标记：模型判断用户情绪低落时会把回复以此标记开头，此标记不会被合成朗读。
const CALM_MARKER = "[[CALM]]";
// 无意义语气字（单独出现时视为杂音，不触发回复）。
const FILLER_CHARS = /^[嗯啊哦呃唉呀嗨嘿诶咦唔噢喔咿嗷哎嘛呐咯嘞嘢哼啧]+$/;

// 无效杂音过滤：空、纯标点/符号、或单个无意义语气字，直接拦截，绝不请求大模型乱回复。
function isMeaningfulSpeech(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  const stripped = trimmed.replace(/[\p{P}\p{S}\s]/gu, "");
  if (!stripped) return false; // 纯标点或符号
  if (!/[\p{L}\p{N}]/u.test(stripped)) return false; // 没有任何文字或数字
  if (stripped.length === 1 && FILLER_CHARS.test(stripped)) return false; // 单字语气杂音
  return true;
}

// 去掉安抚标记，得到真正要说出口的文本。
function stripCalmMarker(value: string): string {
  return value.replace(/^\s*\[\[CALM\]\]\s*/, "").trim();
}

// 只保留最近 12 轮（24 条）合法的对话消息，兼顾记忆与延迟。
function sanitizeHistory(value: unknown): ChatTurn[] {
  if (!Array.isArray(value)) return [];
  const turns: ChatTurn[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if ((role === "user" || role === "assistant") && typeof content === "string" && content.trim()) {
      turns.push({ role, content: content.trim().slice(0, 500) });
    }
  }
  return turns.slice(-HISTORY_ROUNDS * 2);
}

// 听->想->说 的流式一体化端点：大模型开启 stream:true 逐字返回，这里按标点实时切句，
// 第一句一生成就立刻并发请求 TTS 合成，并按句序以 NDJSON 逐行下发给前端边收边播。
// 百炼 API Key 只在此服务端使用，绝不返回给前端。
export async function POST(request: Request) {
  let body: { roomCode?: unknown; text?: unknown; history?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "请求格式不正确" }, { status: 400 });
  }

  if (typeof body.roomCode !== "string" || !/^[A-Z0-9]{8}$/.test(body.roomCode)) {
    return NextResponse.json({ error: "房间码不正确" }, { status: 400 });
  }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  // 空、纯标点或单字杂音：直接拦截，返回 skipped 让前端静默忽略。
  if (!isMeaningfulSpeech(text)) {
    return NextResponse.json({ skipped: true });
  }
  const history = sanitizeHistory(body.history);

  let systemPrompt: string;
  let voiceId: string;
  try {
    const supabase = getSupabaseServer();
    const { data, error } = await supabase
      .from("rooms")
      .select("*")
      .eq("room_code", body.roomCode)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const room = parseRoom(data);
    if (!room || isRoomClosed(room.status, room.remaining_seconds)) {
      return NextResponse.json({ error: INVALID_LINK_MESSAGE }, { status: 403 });
    }
    // 把该客户的专属记忆与特殊经历注入上下文，让模型像老家人一样自然提起往事。
    const memory = room.memories?.trim() ?? "";
    const memoryBlock = memory
      ? `\n\n【这位亲人的专属记忆与特殊经历】\n${memory}\n请像老家人一样，自然地、不经意地在聊天里多提到这些共同往事、乳名和口头禅，切忌生硬罗列。`
      : "";
    systemPrompt = (room.system_prompt?.trim() || DEFAULT_SYSTEM_PROMPT) + memoryBlock;
    voiceId = room.voice_id ?? "";
  } catch (error) {
    const message = error instanceof Error ? error.message : "生成回复失败";
    return NextResponse.json({ error: message }, { status: 502 });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(payload)}\n`));
        } catch {
          closed = true;
        }
      };

      // 客户端断开时立即停止合成与下发，避免继续消耗额度。
      request.signal?.addEventListener("abort", () => {
        closed = true;
      });

      // 逐句并发合成、按句序下发：保证前端收到的音频顺序与文本顺序一致，可直接入队播放。
      let chain: Promise<void> = Promise.resolve();
      let index = 0;
      let sentenceBuffer = "";
      // 情绪状态：解析到安抚标记后，本轮所有短句都切换成心疼、慢速的语音。
      let markerResolved = false;
      let soothing = false;

      const enqueueSentence = (raw: string) => {
        const sentence = raw.trim();
        if (!sentence) return;
        const currentIndex = index;
        index += 1;
        const style = soothing ? TTS_STYLE_SOOTHING : TTS_STYLE_DEFAULT;
        // 立刻发起 TTS（并发进行），再按句序等待结果并下发。
        const tts = synthesizeSpeech(sentence, voiceId, style).catch(() => null);
        chain = chain.then(async () => {
          if (closed) return;
          const result = await tts;
          if (!result || closed) return;
          send({
            type: "audio",
            index: currentIndex,
            text: sentence,
            audio: `data:${result.mime};base64,${result.base64}`,
          });
        });
      };

      // 收到增量：先解析开头可能的安抚标记，再按标点实时切句。
      const handleDelta = (delta: string) => {
        sentenceBuffer += delta;

        if (!markerResolved) {
          const leading = sentenceBuffer.replace(/^\s+/, "");
          const probe = leading.slice(0, CALM_MARKER.length);
          // 仍可能是标记的一部分：先不切句，等更多增量，避免标记被念出来。
          if (leading.length < CALM_MARKER.length && CALM_MARKER.startsWith(probe)) return;
          if (leading.startsWith(CALM_MARKER)) {
            soothing = true;
            sentenceBuffer = leading.slice(CALM_MARKER.length);
          } else {
            sentenceBuffer = leading;
          }
          markerResolved = true;
        }

        // 抽干缓冲区里所有已经完整的短句。
        for (;;) {
          const match = sentenceBuffer.search(SENTENCE_END);
          if (match < 0) break;
          enqueueSentence(sentenceBuffer.slice(0, match + 1));
          sentenceBuffer = sentenceBuffer.slice(match + 1);
        }
        // 长时间无标点：强制按长度切分，避免首句迟迟不发。
        while (sentenceBuffer.length >= MAX_SENTENCE_CHARS) {
          enqueueSentence(sentenceBuffer.slice(0, MAX_SENTENCE_CHARS));
          sentenceBuffer = sentenceBuffer.slice(MAX_SENTENCE_CHARS);
        }
      };

      try {
        const full = await generateReplyStream(systemPrompt, history, text, handleDelta);

        enqueueSentence(sentenceBuffer);
        sentenceBuffer = "";
        await chain;
        send({ type: "done", reply: stripCalmMarker(full) });
      } catch (error) {
        send({ type: "error", message: error instanceof Error ? error.message : "生成回复失败" });
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          /* 已被客户端取消 */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
