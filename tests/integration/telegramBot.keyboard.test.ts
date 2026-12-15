import type { InlineKeyboardMarkup, Update } from "grammy/types";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTelegramBot } from "../../src/bot/telegramBot.js";
import { parseWalletAddress } from "../../src/domain/types.js";
import { createLogger } from "../../src/logger.js";
import { AlertDispatcher } from "../../src/notifiers/dispatcher.js";
import { MonitorService } from "../../src/service/monitorService.js";
import type { SolanaRpcPort } from "../../src/solana/rpcClient.js";
import { SqliteStore } from "../../src/store/sqliteStore.js";
import { COUNTERPARTY_WALLET, WATCHED_WALLET_A } from "../fixtures/solanaTransactions.js";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const chat = { id: 1001, type: "private" as const, first_name: "Tester" };
const user = { id: 1001, is_bot: false, first_name: "Tester" };
const messageId = 50;

function setupBot(store: SqliteStore) {
  const replies: Array<{ text: string; reply_markup?: InlineKeyboardMarkup }> = [];
  const answers: Array<{ text?: string }> = [];
  const edits: Array<{
    chat_id: number;
    message_id: number;
    reply_markup: InlineKeyboardMarkup;
  }> = [];

  server.use(
    http.post("https://api.telegram.org/botBOT_TOKEN/sendMessage", async ({ request }) => {
      const body = (await request.json()) as (typeof replies)[number];
      replies.push(body);
      return HttpResponse.json({
        ok: true,
        result: { message_id: messageId, date: 1_760_000_000, chat, ...body },
      });
    }),
    http.post("https://api.telegram.org/botBOT_TOKEN/answerCallbackQuery", async ({ request }) => {
      answers.push((await request.json()) as (typeof answers)[number]);
      return HttpResponse.json({ ok: true, result: true });
    }),
    http.post(
      "https://api.telegram.org/botBOT_TOKEN/editMessageReplyMarkup",
      async ({ request }) => {
        edits.push((await request.json()) as (typeof edits)[number]);
        return HttpResponse.json({ ok: true, result: true });
      },
    ),
  );

  const rpcPort: SolanaRpcPort = {
    async getTransaction() {
      return null;
    },
    async getSignaturesForAddress() {
      return [];
    },
  };
  const logger = createLogger("silent");
  const service = new MonitorService({
    store,
    rpcPort,
    dispatcher: new AlertDispatcher({ notifiers: [], store, cluster: "mainnet-beta", logger }),
    logger,
    maxWatchedWallets: 2,
  });
  const bot = createTelegramBot({
    botToken: "BOT_TOKEN",
    allowedChatIds: ["1001"],
    service,
    store,
    cluster: "mainnet-beta",
    getStatus: () => ({ running: true, watchedCount: store.countWallets(), reconnectsTotal: 0 }),
    logger,
    botInfo: {
      id: 999,
      is_bot: true,
      first_name: "solwatch",
      username: "solwatch_test_bot",
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
      supports_guest_queries: false,
      needs_inline_query_location: false,
      has_topic_sidebar: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
    },
  });

  async function listWallets() {
    await bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        date: 1_760_000_000,
        chat,
        from: user,
        text: "/list",
        entities: [{ offset: 0, length: 5, type: "bot_command" }],
      },
    });
    const reply = replies.at(-1);
    if (!reply?.reply_markup) throw new Error("Expected /list to return an inline keyboard");
    return { text: reply.text, reply_markup: reply.reply_markup };
  }

  async function callback(data: string, message: Awaited<ReturnType<typeof listWallets>>) {
    const update: Update = {
      update_id: 2,
      callback_query: {
        id: "cb_keyboard",
        from: user,
        chat_instance: "inst",
        data,
        message: { message_id: messageId, date: 1_760_000_000, chat, ...message },
      },
    };
    await bot.handleUpdate(update);
  }

  return { service, replies, answers, edits, listWallets, callback };
}

const target = parseWalletAddress(WATCHED_WALLET_A);
const other = parseWalletAddress(COUNTERPARTY_WALLET);

describe("Telegram wallet keyboard callbacks", () => {
  it.each([
    { enabled: true, label: "Resume", feedback: "Paused" },
    { enabled: false, label: "Pause", feedback: "Resumed" },
  ])("edits the original keyboard to show $label", async ({ enabled, label, feedback }) => {
    const store = new SqliteStore(":memory:");
    try {
      const { service, replies, answers, edits, listWallets, callback } = setupBot(store);
      await service.addWallet(target, "Treasury");
      await service.addWallet(other, "Other");
      await service.updateWallet(target, { enabled });
      const message = await listWallets();
      const originalRows = message.reply_markup.inline_keyboard;
      expect(originalRows).toHaveLength(2);
      const replyCount = replies.length;

      await callback(`w:t:${target}`, message);

      expect(store.getWallet(target)?.enabled).toBe(!enabled);
      expect(answers).toHaveLength(1);
      expect(answers[0]?.text).toContain(feedback);
      expect(edits, "Expected an edit of the original keyboard").toHaveLength(1);
      expect(edits[0]).toMatchObject({ chat_id: chat.id, message_id: messageId });
      const expectedRows = originalRows.map((row) =>
        row.map((button) =>
          "callback_data" in button && button.callback_data === `w:t:${target}`
            ? { ...button, text: button.text.replace(/^(Pause|Resume)/, label) }
            : button,
        ),
      );
      expect(edits[0]?.reply_markup.inline_keyboard).toEqual(expectedRows);
      expect(replies).toHaveLength(replyCount);
    } finally {
      store.close();
    }
  });

  it("removes only the deleted wallet row from the original keyboard", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const { service, replies, answers, edits, listWallets, callback } = setupBot(store);
      await service.addWallet(target, "Treasury");
      await service.addWallet(other, "Other");
      const message = await listWallets();
      const originalRows = message.reply_markup.inline_keyboard;
      expect(originalRows).toHaveLength(2);
      const replyCount = replies.length;

      await callback(`w:d:${target}`, message);

      expect(store.getWallet(target)).toBeNull();
      expect(store.getWallet(other)).not.toBeNull();
      expect(answers).toHaveLength(1);
      expect(answers[0]?.text).toContain("Removed");
      expect(edits, "Expected an edit of the original keyboard").toHaveLength(1);
      expect(edits[0]).toMatchObject({ chat_id: chat.id, message_id: messageId });
      const expectedRows = originalRows.filter(
        (row) =>
          !row.some(
            (button) => "callback_data" in button && button.callback_data === `w:d:${target}`,
          ),
      );
      expect(expectedRows).toHaveLength(1);
      expect(edits[0]?.reply_markup.inline_keyboard).toEqual(expectedRows);
      expect(replies).toHaveLength(replyCount);
    } finally {
      store.close();
    }
  });

  it("clears the keyboard when the last wallet is removed", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const { service, replies, answers, edits, listWallets, callback } = setupBot(store);
      await service.addWallet(target, "Treasury");
      const message = await listWallets();
      expect(message.reply_markup.inline_keyboard).toHaveLength(1);
      const replyCount = replies.length;

      await callback(`w:d:${target}`, message);

      expect(store.countWallets()).toBe(0);
      expect(answers[0]?.text).toContain("Removed");
      expect(edits).toHaveLength(1);
      expect(edits[0]).toMatchObject({ chat_id: chat.id, message_id: messageId });
      expect(edits[0]?.reply_markup.inline_keyboard).toEqual([]);
      expect(replies).toHaveLength(replyCount);
    } finally {
      store.close();
    }
  });

  it.each([
    "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
    "MESSAGE_NOT_MODIFIED",
  ])("ignores an unchanged-keyboard error: %s", async (description) => {
    const store = new SqliteStore(":memory:");
    try {
      const { service, replies, answers, edits, listWallets, callback } = setupBot(store);
      await service.addWallet(target, "Treasury");
      const message = await listWallets();
      const replyCount = replies.length;
      server.use(
        http.post(
          "https://api.telegram.org/botBOT_TOKEN/editMessageReplyMarkup",
          async ({ request }) => {
            edits.push((await request.json()) as (typeof edits)[number]);
            return HttpResponse.json({ ok: false, error_code: 400, description }, { status: 400 });
          },
        ),
      );

      await callback(`w:t:${target}`, message);

      expect(store.getWallet(target)?.enabled).toBe(false);
      expect(answers[0]?.text).toContain("Paused");
      expect(edits).toHaveLength(1);
      expect(replies).toHaveLength(replyCount);
    } finally {
      store.close();
    }
  });

  it("does not swallow unrelated Telegram edit errors", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const { service, replies, answers, edits, listWallets, callback } = setupBot(store);
      await service.addWallet(target, "Treasury");
      const message = await listWallets();
      const replyCount = replies.length;
      const description = "Bad Request: message can't be edited";
      server.use(
        http.post(
          "https://api.telegram.org/botBOT_TOKEN/editMessageReplyMarkup",
          async ({ request }) => {
            edits.push((await request.json()) as (typeof edits)[number]);
            return HttpResponse.json({ ok: false, error_code: 400, description }, { status: 400 });
          },
        ),
      );

      await expect(callback(`w:t:${target}`, message)).rejects.toMatchObject({
        error: expect.objectContaining({ description }),
      });
      expect(store.getWallet(target)?.enabled).toBe(false);
      expect(answers[0]?.text).toContain("Paused");
      expect(edits).toHaveLength(1);
      expect(replies).toHaveLength(replyCount);
    } finally {
      store.close();
    }
  });
});
