import { describe, expect, it } from "vitest";
import { sendTelegramMessage } from "../src/notify/telegram.js";

interface RecordedCall {
  url: string;
  init?: RequestInit;
}

function fakeFetch(status: number, body: unknown): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("sendTelegramMessage", () => {
  it("posts chat_id and text to the Telegram Bot API", async () => {
    const { fetchImpl, calls } = fakeFetch(200, { ok: true });
    await sendTelegramMessage({ botToken: "123:abc", chatId: "999", text: "hello", fetchImpl });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init?.body))).toMatchObject({
      chat_id: "999",
      text: "hello",
      disable_web_page_preview: true,
    });
  });

  it("throws on non-2xx responses", async () => {
    const { fetchImpl } = fakeFetch(400, { ok: false, description: "Bad Request" });
    await expect(
      sendTelegramMessage({ botToken: "t", chatId: "c", text: "x", fetchImpl }),
    ).rejects.toThrow(/Telegram API error \(HTTP 400\)/);
  });

  it("throws when the API answers ok:false", async () => {
    const { fetchImpl } = fakeFetch(200, { ok: false, description: "chat not found" });
    await expect(
      sendTelegramMessage({ botToken: "t", chatId: "c", text: "x", fetchImpl }),
    ).rejects.toThrow(/chat not found/);
  });
});
