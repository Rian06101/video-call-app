import { NextResponse } from "next/server";
import { generateReplyStream, synthesizeSpeech, type ChatTurn } from "@/lib/bailian";
import { isRoomClosed } from "@/lib/format";
import { parseRoom } from "@/lib/parse-room";
import { DEFAULT_SYSTEM_PROMPT } from "@/lib/persona";
import { getSupabaseServer } from "@/lib/supabase/server";
import { INVALID_LINK_MESSAGE } from "@/lib/types";

// 句子切分：遇到这些标点（含中文逗号、顿号）即视为一个短句结束。
const SENTENCE_END = /[。！？!?；;，,、\n]/;
// 长时间没有出现标点时强制切分，保证首句不会无限等待。
const MAX_SENTENCE_CHARS = 30;

// 只保留最近 6 轮（12 条）合法的对话消息，避免被超长历史拖慢。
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
  return turns.slice(-12);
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
  if (!text) {
    return NextResponse.json({ error: "没有识别到语音内容" }, { status: 400 });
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
    systemPrompt = room.system_prompt?.trim() || DEFAULT_SYSTEM_PROMPT;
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

      const enqueueSentence = (raw: string) => {
        const sentence = raw.trim();
        if (!sentence) return;
        const currentIndex = index;
        index += 1;
        // 立刻发起 TTS（并发进行），再按句序等待结果并下发。
        const tts = synthesizeSpeech(sentence, voiceId).catch(() => null);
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

      try {
        const reply = await generateReplyStream(systemPrompt, history, text, (delta) => {
          sentenceBuffer += delta;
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
        });

        enqueueSentence(sentenceBuffer);
        sentenceBuffer = "";
        await chain;
        send({ type: "done", reply });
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
