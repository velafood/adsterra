export interface TelegramMessageOptions {
  botToken: string;
  chatId: string;
  text: string;
  fetchImpl?: typeof fetch;
}

/** Sends a plain-text Telegram message via the Bot API. */
export async function sendTelegramMessage(opts: TelegramMessageOptions): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `https://api.telegram.org/bot${opts.botToken}/sendMessage`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: opts.chatId,
      text: opts.text,
      disable_web_page_preview: true,
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`Telegram API error (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  let parsed: { ok?: boolean; description?: string };
  try {
    parsed = JSON.parse(body) as { ok?: boolean; description?: string };
  } catch {
    throw new Error(`Telegram API returned a non-JSON response: ${body.slice(0, 300)}`);
  }
  if (parsed.ok !== true) {
    throw new Error(`Telegram API rejected the message: ${parsed.description ?? body.slice(0, 300)}`);
  }
}
