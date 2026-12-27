import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import sharp from "sharp";
import { cleanSecretCode, cleanStockText, stripSecretCodeFromTitle } from "@/lib/stock-title";
import { createAdminClient, hasSupabaseAdminEnv, hasSupabaseEnv } from "@/lib/supabase/server";

export const runtime = "nodejs";

type TelegramMessage = {
  chat?: {
    id?: number | string;
    title?: string;
    type?: "private" | "group" | "supergroup" | "channel" | string;
    username?: string;
  };
  caption?: string;
  document?: {
    file_id?: string;
    file_name?: string;
    mime_type?: string;
  };
  date?: number;
  from?: {
    id?: number;
    first_name?: string;
    username?: string;
  };
  forward_from_chat?: {
    id?: number | string;
    title?: string;
    type?: string;
    username?: string;
  };
  forward_from_message_id?: number;
  forward_origin?: {
    chat?: {
      id?: number | string;
      title?: string;
      type?: string;
      username?: string;
    };
    message_id?: number;
    sender_chat?: {
      id?: number | string;
      title?: string;
      type?: string;
      username?: string;
    };
    type?: string;
  };
  media_group_id?: string;
  photo?: Array<{
    file_id: string;
    file_size?: number;
    height: number;
    width: number;
  }>;
  reply_to_message?: TelegramMessage;
  message_id?: number;
  sticker?: {
    emoji?: string;
    file_id?: string;
  };
  text?: string;
};

type TelegramCallbackQuery = {
  data?: string;
  from?: {
    id?: number;
  };
  id: string;
  message?: TelegramMessage;
};

type TelegramUpdate = {
  callback_query?: TelegramCallbackQuery;
  edited_message?: TelegramMessage;
  message?: TelegramMessage;
};

type SettingsRow = {
  id: string;
  game_categories: string[] | null;
  employee_permissions?: Record<string, unknown> | null;
};

type TelegramStockSourceMessageKind = "title" | "selling_price" | "private_note" | "image" | "other";

type TelegramStockSourceMessage = {
  kind: TelegramStockSourceMessageKind;
  messageId: number;
};

type TelegramRuntimeKey =
  | "telegram_stock_drafts"
  | "telegram_group_stock_queue"
  | "telegram_group_queue_edits"
  | "telegram_group_stock_blocks";

type TelegramRuntimeRow = {
  key: TelegramRuntimeKey;
  data: Record<string, unknown> | null;
};

type TelegramStockDraft = {
  id: string;
  accountTitle?: string;
  chatId: string;
  createdAt: string;
  editingField?: "title" | "private_note" | "selling_price" | "buying_price" | null;
  gameName?: string;
  groupQueueItemId?: string;
  imageFileIds: string[];
  buyingPrice?: number;
  mediaGroupId?: string;
  note?: string;
  previewMessageId?: number;
  secretCode?: string | null;
  sellingPrice?: number;
  sourceChatId?: string;
  sourceChatTitle?: string;
  sourceMessages?: TelegramStockSourceMessage[];
  stage: "collecting" | "awaiting_buying_price" | "ready_for_approval";
  updatedAt: string;
  userId: string;
};

type TelegramSentMessage = {
  message_id?: number;
};

type TelegramGroupStockQueueItem = {
  accountTitle: string;
  buyingPrice?: number;
  createdAt: string;
  gameName: string;
  id: string;
  imageFileIds: string[];
  mediaGroupId?: string;
  note?: string;
  secretCode?: string | null;
  sellingPrice?: number;
  sourceChatId: string;
  sourceChatTitle?: string;
  sourceMessageId?: number;
  sourceMessages?: TelegramStockSourceMessage[];
  status: "pending";
  updatedAt: string;
};

type TelegramGroupQueueEditField = "title" | "private_note" | "selling_price" | "buying_price";

type TelegramGroupQueueEdit = {
  chatId: string;
  createdAt: string;
  field: TelegramGroupQueueEditField;
  itemId: string;
  userId: string;
};

type TelegramGroupStockBlock = {
  createdAt: string;
  imageFileIds: string[];
  sourceChatId: string;
  sourceChatTitle?: string;
  sourceMessageId?: number;
  sourceMessages?: TelegramStockSourceMessage[];
  texts: string[];
  updatedAt: string;
};

const DEFAULT_SETTINGS_PAYLOAD = {
  business_name: "Kings Rock",
  currency: "USD",
  game_categories: ["Mobile Legends", "Clash of Clans"],
  sale_source_websites: ["PlayerAuctions", "G2G", "FunPay", "Eldorado", "Igitems", "U7BUY"],
  expense_categories: ["gmail_purchase", "ads", "website_fee", "employee_payment", "scam_account", "refund_account", "other"],
  employee_permissions: {
    can_view_profit: false,
    can_view_buying_price: false
  }
};
const TELEGRAM_IMAGE_MAX_DIMENSION = 1600;
const TELEGRAM_IMAGE_QUALITY = 76;
const TELEGRAM_GROUP_CLOSE_DELAY_MS = 2500;
const TELEGRAM_RUNTIME_KEYS = [
  "telegram_stock_drafts",
  "telegram_group_stock_queue",
  "telegram_group_queue_edits",
  "telegram_group_stock_blocks"
] as const satisfies readonly TelegramRuntimeKey[];

function jsonOk(extra: Record<string, unknown> = {}) {
  return NextResponse.json({ ok: true, ...extra });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function botToken() {
  return process.env.TELEGRAM_BOT_TOKEN ?? "";
}

function getAllowedUserIds() {
  return new Set(
    (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean)
  );
}

function parseGameCommand(text: string) {
  const match = text.match(/^\/addgame(?:@\w+)?\s+(.+)$/i);
  return match?.[1]?.trim() ?? "";
}

function isStartStockImportCommand(text: string) {
  return /^\/(addgame|addstock)(?:@\w+)?$/i.test(text);
}

function isHelpCommand(text: string) {
  return /^\/(start|help)(?:@\w+)?$/i.test(text);
}

function isGamesCommand(text: string) {
  return /^\/games(?:@\w+)?$/i.test(text);
}

function isCancelStockCommand(text: string) {
  return /^\/cancelstock(?:@\w+)?$/i.test(text);
}

function isDraftCommand(text: string) {
  return /^\/draft(?:@\w+)?$/i.test(text);
}

function isReviewMissingCommand(text: string) {
  return /^\/(reviewmissing|missing|checkmissing)(?:@\w+)?$/i.test(text);
}

function isApproveAllMissingCommand(text: string) {
  return /^\/(approveallmissing|addallmissing)(?:@\w+)?$/i.test(text);
}

function isGroupChat(message: TelegramMessage) {
  const chatType = message.chat?.type;
  return chatType === "group" || chatType === "supergroup" || chatType === "channel";
}

function isPrivateChat(message: TelegramMessage) {
  return message.chat?.type === "private";
}

function getForwardSource(message: TelegramMessage) {
  const originChat = message.forward_origin?.chat ?? message.forward_origin?.sender_chat ?? message.forward_from_chat;
  const chatId = originChat?.id;
  const messageId = message.forward_origin?.message_id ?? message.forward_from_message_id;

  if (!chatId && !messageId) return null;

  return {
    chatId: chatId ? String(chatId) : undefined,
    messageId,
    title: originChat?.title ?? originChat?.username
  };
}

function normalizeGameName(value: string) {
  const gameName = cleanStockText(value);
  if (!gameName) return "";
  return gameName.slice(0, 80);
}

function uniqueCategories(categories: string[]) {
  return categories.filter(
    (category, index, allCategories) =>
      allCategories.findIndex((item) => item.trim().toLowerCase() === category.trim().toLowerCase()) === index
  );
}

async function sendTelegramMessage(
  chatId: number | string,
  text: string,
  extra: Record<string, unknown> = {}
) {
  const token = botToken();
  if (!token) return null;

  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        ...extra
      })
    });
    const payload = (await response.json()) as { ok?: boolean; result?: TelegramSentMessage };
    return payload.ok ? payload.result ?? null : null;
  } catch {
    // Telegram retries webhook delivery; a reply failure should not repeat a database write.
    return null;
  }
}

async function callTelegramApi<T>(method: string, body: Record<string, unknown>) {
  const token = botToken();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is missing.");

  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const payload = (await response.json()) as { ok?: boolean; result?: T; description?: string };

  if (!response.ok || !payload.ok || typeof payload.result === "undefined") {
    throw new Error(payload.description ?? `Telegram ${method} failed.`);
  }

  return payload.result;
}

async function editTelegramMessageText(chatId: number | string, messageId: number, text: string, extra: Record<string, unknown> = {}) {
  try {
    await callTelegramApi<TelegramSentMessage | boolean>("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      ...extra
    });
    return true;
  } catch {
    return false;
  }
}

async function answerTelegramCallback(callbackQueryId: string, text?: string) {
  try {
    await callTelegramApi<boolean>("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text, show_alert: false } : {})
    });
  } catch {
    // Best effort only.
  }
}

async function setTelegramCommands() {
  try {
    await callTelegramApi<boolean>("setMyCommands", {
      commands: [
        { command: "start", description: "Show bot help" },
        { command: "addgame", description: "Start stock import or add a game name" },
        { command: "addstock", description: "Start a stock account draft" },
        { command: "games", description: "Show saved game names" },
        { command: "draft", description: "Show current stock draft" },
        { command: "reviewmissing", description: "Review missing accounts found in groups" },
        { command: "addallmissing", description: "Add complete missing accounts" },
        { command: "cancelstock", description: "Delete current stock draft" }
      ]
    });
  } catch {
    // Command menu setup should never block webhook handling.
  }
}

async function getSettings() {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("settings")
    .select("id,game_categories,employee_permissions")
    .limit(1)
    .maybeSingle<SettingsRow>();

  if (error) throw new Error(error.message);
  if (!data) return null;

  return {
    ...data,
    employee_permissions: await getTelegramRuntimePermissions(data.employee_permissions ?? {})
  };
}

async function getTelegramRuntimePermissions(legacyPermissions: Record<string, unknown>) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("telegram_runtime_state")
    .select("key,data")
    .in("key", [...TELEGRAM_RUNTIME_KEYS]);

  if (error) throw new Error(error.message);

  return Object.fromEntries(
    TELEGRAM_RUNTIME_KEYS.map((key) => {
      const runtimeRow = (data as TelegramRuntimeRow[] | null)?.find((row) => row.key === key);
      return [key, runtimeRow?.data ?? legacyPermissions[key] ?? {}];
    })
  );
}

function objectMap<T>(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, T>)
    : {};
}

function getGroupQueue(settings: SettingsRow | null) {
  return objectMap<TelegramGroupStockQueueItem>(settings?.employee_permissions?.telegram_group_stock_queue);
}

function getDrafts(settings: SettingsRow | null) {
  return objectMap<TelegramStockDraft>(settings?.employee_permissions?.telegram_stock_drafts);
}

function getGroupQueueEdits(settings: SettingsRow | null) {
  return objectMap<TelegramGroupQueueEdit>(settings?.employee_permissions?.telegram_group_queue_edits);
}

function compactGroupQueue(queue: Record<string, TelegramGroupStockQueueItem>) {
  return Object.fromEntries(
    Object.values(queue)
      .filter((item) => item.status === "pending")
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .slice(0, 120)
      .map((item) => [item.id, item])
  );
}

async function saveTelegramRuntimeMap(key: TelegramRuntimeKey, data: Record<string, unknown>) {
  const supabase = createAdminClient();
  const { error } = await supabase
    .from("telegram_runtime_state")
    .upsert(
      {
        key,
        data,
        updated_at: new Date().toISOString()
      },
      { onConflict: "key" }
    );

  if (error) throw new Error(error.message);
}

function draftKey(chatId: number | string, userId: string) {
  return `${chatId}:${userId}`;
}

function queueEditKey(chatId: number | string, userId: string) {
  return `${chatId}:${userId}`;
}

function groupBlockKey(chatId: number | string) {
  return String(chatId);
}

function privateRecoveryBlockKey(sourceChatId: number | string, privateChatId: number | string) {
  return `private-recovery:${privateChatId}:${sourceChatId}`;
}

type TelegramBlockFragmentRow = {
  id: string;
  block_key: string;
  source_chat_id: string;
  source_chat_title: string | null;
  message_id: number | null;
  media_group_id: string | null;
  text: string | null;
  image_file_ids: string[] | null;
  source_message: TelegramStockSourceMessage | null;
  created_at: string;
};

// Stock blocks are collected as append-only fragment rows, one per incoming
// message. Concurrent album/title/note/price updates insert separate rows
// instead of read-merge-writing one shared JSON block, so fragments can no
// longer overwrite each other. The closing checkmark assembles the block.
async function insertBlockFragment(
  blockKey: string,
  source: { sourceChatId: string; sourceChatTitle?: string; sourceMessageId?: number },
  message: TelegramMessage,
  text: string,
  imageFileIds: string[]
) {
  const supabase = createAdminClient();
  const sourceMessageId = source.sourceMessageId ?? message.message_id;
  const { error } = await supabase.from("telegram_block_fragments").insert({
    block_key: blockKey,
    source_chat_id: source.sourceChatId,
    source_chat_title: source.sourceChatTitle ?? null,
    message_id: sourceMessageId ?? null,
    media_group_id: message.media_group_id ?? null,
    text: text || null,
    image_file_ids: imageFileIds,
    source_message: sourceMessageFromTelegramMessage(message, text, imageFileIds, sourceMessageId)
  });

  // A unique-violation means Telegram retried an update we already stored.
  if (error && error.code !== "23505") {
    throw new Error(error.message);
  }
}

async function loadBlockFragments(blockKey: string) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("telegram_block_fragments")
    .select(
      "id,block_key,source_chat_id,source_chat_title,message_id,media_group_id,text,image_file_ids,source_message,created_at"
    )
    .eq("block_key", blockKey)
    .order("created_at", { ascending: true })
    .order("message_id", { ascending: true, nullsFirst: false });

  if (error) throw new Error(error.message);
  return (data ?? []) as TelegramBlockFragmentRow[];
}

async function hasOpenBlockFragments(blockKey: string) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("telegram_block_fragments")
    .select("id")
    .eq("block_key", blockKey)
    .limit(1);

  if (error) throw new Error(error.message);
  return Boolean(data?.length);
}

function assembleBlockFromFragments(
  fragments: TelegramBlockFragmentRow[],
  source: { sourceChatId: string; sourceChatTitle?: string }
): TelegramGroupStockBlock {
  return {
    createdAt: fragments[0]?.created_at ?? new Date().toISOString(),
    imageFileIds: [...new Set(fragments.flatMap((fragment) => fragment.image_file_ids ?? []))].slice(0, 15),
    sourceChatId: source.sourceChatId,
    sourceChatTitle:
      source.sourceChatTitle ??
      fragments.find((fragment) => fragment.source_chat_title)?.source_chat_title ??
      undefined,
    sourceMessageId: fragments.find((fragment) => fragment.message_id)?.message_id ?? undefined,
    sourceMessages: mergeSourceMessages(
      ...fragments
        .map((fragment) => fragment.source_message)
        .filter((sourceMessage): sourceMessage is TelegramStockSourceMessage => Boolean(sourceMessage))
    ),
    texts: [
      ...new Set(
        fragments.map((fragment) => fragment.text).filter((text): text is string => Boolean(text))
      )
    ],
    updatedAt: fragments[fragments.length - 1]?.created_at ?? new Date().toISOString()
  };
}

async function flushBlockFragments(
  blockKey: string,
  source: { sourceChatId: string; sourceChatTitle?: string },
  notify = true
) {
  // Give album stragglers a moment to land before assembling the block.
  await sleep(TELEGRAM_GROUP_CLOSE_DELAY_MS);
  const fragments = await loadBlockFragments(blockKey);
  if (!fragments.length) return false;

  const block = assembleBlockFromFragments(fragments, source);
  const queued = await queueGroupBlock(block, notify);

  const supabase = createAdminClient();
  const { error } = await supabase
    .from("telegram_block_fragments")
    .delete()
    .in(
      "id",
      fragments.map((fragment) => fragment.id)
    );
  if (error) throw new Error(error.message);

  return queued;
}

async function listFragmentBlockSources(blockKeyLike?: string) {
  const supabase = createAdminClient();
  let query = supabase
    .from("telegram_block_fragments")
    .select("block_key,source_chat_id,source_chat_title");
  if (blockKeyLike) {
    query = query.like("block_key", blockKeyLike);
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const sources = new Map<string, { sourceChatId: string; sourceChatTitle?: string }>();
  for (const row of data ?? []) {
    if (!sources.has(row.block_key)) {
      sources.set(row.block_key, {
        sourceChatId: row.source_chat_id,
        sourceChatTitle: row.source_chat_title ?? undefined
      });
    }
  }
  return sources;
}

async function flushPrivateRecoveryFragments(privateChatId: number | string, notify = true) {
  const sources = await listFragmentBlockSources(`private-recovery:${privateChatId}:%`);
  let flushed = false;
  for (const [blockKey, source] of sources) {
    flushed =
      (await flushBlockFragments(
        blockKey,
        { ...source, sourceChatTitle: source.sourceChatTitle ?? "Telegram private recovery" },
        notify
      )) || flushed;
  }
  return flushed;
}

// A checkmark opens recovery mode via a marker fragment. If only stale
// markers remain (no real content for 30+ minutes), clear them so plain
// forwards go back to the normal draft import flow.
async function hasOpenPrivateRecoveryContent(privateChatId: number | string) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("telegram_block_fragments")
    .select("id,text,image_file_ids,created_at")
    .like("block_key", `private-recovery:${privateChatId}:%`);
  if (error) throw new Error(error.message);
  if (!data?.length) return false;

  const hasContent = data.some(
    (fragment) => fragment.text || (fragment.image_file_ids?.length ?? 0) > 0
  );
  if (hasContent) return true;

  const newestMarkerAt = Math.max(
    ...data.map((fragment) => new Date(fragment.created_at).getTime())
  );
  if (Date.now() - newestMarkerAt <= 30 * 60 * 1000) return true;

  await supabase
    .from("telegram_block_fragments")
    .delete()
    .in(
      "id",
      data.map((fragment) => fragment.id)
    );
  return false;
}

function isGroupStockFragment(text: string, imageFileIds: string[]) {
  if (imageFileIds.length) return true;
  if (!text || text.startsWith("/")) return false;
  return Boolean(extractSecretCode(text) || looksLikePrivateNote(text) || parseMoney(text) !== null);
}

function isEmptyShellGroupQueueItem(item: TelegramGroupStockQueueItem) {
  return (
    Boolean(item.accountTitle) &&
    !item.imageFileIds.length &&
    !item.note &&
    typeof item.sellingPrice !== "number"
  );
}

function isUnusableGroupQueueItem(item: TelegramGroupStockQueueItem) {
  return !item.accountTitle && !item.imageFileIds.length;
}

async function saveDraft(key: string, draft: TelegramStockDraft | null) {
  const settings = await getSettings();

  if (!settings) {
    throw new Error("Settings row was not found. Add settings first from the app.");
  }

  const drafts = {
    ...getDrafts(settings)
  };

  if (draft) {
    drafts[key] = draft;
  } else {
    delete drafts[key];
  }

  await saveTelegramRuntimeMap("telegram_stock_drafts", drafts);
}

async function getDraft(key: string) {
  return getDrafts(await getSettings())[key] ?? null;
}

async function saveGroupQueueItem(item: TelegramGroupStockQueueItem | null) {
  const settings = await getSettings();

  if (!settings) {
    throw new Error("Settings row was not found. Add settings first from the app.");
  }

  const queue = {
    ...getGroupQueue(settings)
  };

  if (item) {
    queue[item.id] = item;
  }

  await saveTelegramRuntimeMap("telegram_group_stock_queue", item ? compactGroupQueue(queue) : queue);
}

async function deleteGroupQueueItem(itemId: string) {
  const settings = await getSettings();

  if (!settings) {
    throw new Error("Settings row was not found. Add settings first from the app.");
  }

  const queue = {
    ...getGroupQueue(settings)
  };
  delete queue[itemId];

  await saveTelegramRuntimeMap("telegram_group_stock_queue", queue);
}

async function pruneUnusableGroupQueueItems() {
  const settings = await getSettings();

  if (!settings) {
    throw new Error("Settings row was not found. Add settings first from the app.");
  }

  const queue = {
    ...getGroupQueue(settings)
  };
  const unusableIds = Object.values(queue)
    .filter(isUnusableGroupQueueItem)
    .map((item) => item.id);

  if (!unusableIds.length) return 0;

  for (const itemId of unusableIds) {
    delete queue[itemId];
  }

  await saveTelegramRuntimeMap("telegram_group_stock_queue", queue);
  return unusableIds.length;
}

async function saveGroupQueueEdit(key: string, edit: TelegramGroupQueueEdit | null) {
  const settings = await getSettings();

  if (!settings) {
    throw new Error("Settings row was not found. Add settings first from the app.");
  }

  const edits = {
    ...getGroupQueueEdits(settings)
  };

  if (edit) {
    edits[key] = edit;
  } else {
    delete edits[key];
  }

  await saveTelegramRuntimeMap("telegram_group_queue_edits", edits);
}

async function getGroupQueueEdit(key: string) {
  return getGroupQueueEdits(await getSettings())[key] ?? null;
}

function shouldQueueParsedGroupBlock(parsedBlock: ReturnType<typeof parseGroupBlock>) {
  if (!parsedBlock.accountTitle && !parsedBlock.imageFileIds.length && !parsedBlock.note && typeof parsedBlock.sellingPrice !== "number") {
    return false;
  }

  if (!parsedBlock.accountTitle && !parsedBlock.imageFileIds.length) {
    return false;
  }

  return !(
    parsedBlock.accountTitle &&
    !parsedBlock.imageFileIds.length &&
    !parsedBlock.note &&
    typeof parsedBlock.sellingPrice !== "number"
  );
}

async function queueGroupBlock(block: TelegramGroupStockBlock, notify = true) {
  const settings = await getSettings();
  const queue = getGroupQueue(settings);
  const settingsCategories = Array.isArray(settings?.game_categories) ? settings.game_categories : [];
  const parsedBlock = parseGroupBlock(block, settingsCategories);
  const now = new Date().toISOString();

  const hasStockContent = Boolean(
    parsedBlock.accountTitle || parsedBlock.imageFileIds.length || parsedBlock.note || parsedBlock.secretCode
  );
  if (!shouldQueueParsedGroupBlock(parsedBlock) && !hasStockContent) {
    // Never drop a block silently: tell the owner what was ignored.
    if (notify && (block.texts.length || block.imageFileIds.length)) {
      await notifyAllowedUsersText(
        `Ignored a non-stock block from ${block.sourceChatTitle ?? block.sourceChatId} (${block.texts.length} message(s), ${block.imageFileIds.length} image(s)). Nothing was added.`
      );
    }
    return true;
  }

  const duplicateStock = parsedBlock.accountTitle
    ? await isDuplicateStockAccount(parsedBlock.secretCode, parsedBlock.accountTitle)
    : false;

  if (duplicateStock) {
    if (notify) {
      await notifyAllowedUsersText(
        `Duplicate skipped: ${parsedBlock.secretCode ?? parsedBlock.accountTitle} from ${block.sourceChatTitle ?? block.sourceChatId} is already on the site.`
      );
    }
    return true;
  }

  const duplicateQueueItem = parsedBlock.accountTitle
    ? findGroupQueueDuplicate(
        queue,
        block.sourceChatId,
        undefined,
        parsedBlock.secretCode,
        parsedBlock.accountTitle
      )
    : null;

  const item: TelegramGroupStockQueueItem = {
    accountTitle: parsedBlock.accountTitle,
    buyingPrice: 0,
    createdAt: duplicateQueueItem?.createdAt ?? block.createdAt,
    gameName: parsedBlock.gameName,
    id: duplicateQueueItem?.id ?? randomUUID(),
    imageFileIds: [...new Set([...(duplicateQueueItem?.imageFileIds ?? []), ...parsedBlock.imageFileIds])].slice(0, 15),
    note: parsedBlock.note ?? duplicateQueueItem?.note,
    secretCode: parsedBlock.secretCode,
    sellingPrice: parsedBlock.sellingPrice ?? duplicateQueueItem?.sellingPrice,
    sourceChatId: block.sourceChatId,
    sourceChatTitle: block.sourceChatTitle,
    sourceMessageId: block.sourceMessageId,
    sourceMessages: mergeSourceMessages(duplicateQueueItem?.sourceMessages, block.sourceMessages),
    status: "pending",
    updatedAt: now
  };

  if (missingGroupQueueFields(item).length === 0) {
    try {
      const created = await createStockAccountFromGroupQueueItem(item, String(block.sourceChatId), "group-auto");
      if (duplicateQueueItem) {
        await deleteGroupQueueItem(duplicateQueueItem.id);
      }
      if (notify) await notifyAllowedUsersStockAdded(created, item.sellingPrice, item.sourceChatTitle);
      return true;
    } catch (error) {
      await saveGroupQueueItem(item);
      if (notify && !duplicateQueueItem) {
        await Promise.all(
          [...getAllowedUserIds()].map((allowedUserId) =>
            sendTelegramMessage(
              allowedUserId,
              error instanceof Error ? `Could not auto-add stock account: ${error.message}` : "Could not auto-add stock account."
            )
          )
        );
      }
      return true;
    }
  }

  await saveGroupQueueItem(item);
  if (notify && !duplicateQueueItem) {
    await notifyAllowedUsersAboutGroupItem(item);
  }

  return true;
}

async function flushOpenGroupBlocks(notify = false) {
  const sources = await listFragmentBlockSources();
  for (const [blockKey, source] of sources) {
    await flushBlockFragments(blockKey, source, notify);
  }
}

async function addGameCategory(gameName: string) {
  const supabase = createAdminClient();
  const settings = await getSettings();

  if (!settings) {
    const seededCategories = uniqueCategories([...DEFAULT_SETTINGS_PAYLOAD.game_categories, gameName]);
    const { data, error } = await supabase
      .from("settings")
      .insert({
        ...DEFAULT_SETTINGS_PAYLOAD,
        game_categories: seededCategories
      })
      .select("game_categories")
      .single<{ game_categories: string[] | null }>();

    if (error) throw new Error(error.message);

    revalidatePath("/stock-accounts");
    revalidatePath("/settings");

    return {
      message: `${gameName} added for everyone.`,
      gameCategories: data.game_categories ?? seededCategories
    };
  }

  const existingCategories = Array.isArray(settings.game_categories) ? settings.game_categories : [];
  const alreadyExists = existingCategories.some(
    (category) => category.trim().toLowerCase() === gameName.toLowerCase()
  );

  if (alreadyExists) {
    return {
      message: `${gameName} already exists.`,
      gameCategories: existingCategories
    };
  }

  const nextCategories = [...existingCategories, gameName];
  const { data, error } = await supabase
    .from("settings")
    .update({ game_categories: nextCategories })
    .eq("id", settings.id)
    .select("game_categories")
    .single<{ game_categories: string[] | null }>();

  if (error) throw new Error(error.message);

  revalidatePath("/stock-accounts");
  revalidatePath("/settings");

  return {
    message: `${gameName} added for everyone.`,
    gameCategories: data.game_categories ?? nextCategories
  };
}

async function listGameCategories() {
  const settings = await getSettings();
  return Array.isArray(settings?.game_categories) ? settings.game_categories : [];
}

function messageText(message: TelegramMessage) {
  return (message.text ?? message.caption ?? "").trim();
}

function largestTelegramPhoto(message: TelegramMessage) {
  return message.photo?.length
    ? [...message.photo].sort((a, b) => (b.file_size ?? b.width * b.height) - (a.file_size ?? a.width * a.height))[0]
    : null;
}

function isCheckmarkSeparator(message: TelegramMessage, text: string) {
  const normalizedText = text.replace(/\ufe0f/g, "").replace(/\s+/g, "");
  const normalizedStickerEmoji = (message.sticker?.emoji ?? "").replace(/\ufe0f/g, "").replace(/\s+/g, "");
  const stickerOnlyMessage =
    Boolean(message.sticker?.file_id) && !text && !message.photo?.length && !message.document?.file_id;
  const photo = largestTelegramPhoto(message);
  const squareSmallPhotoOnly =
    Boolean(photo) &&
    !text &&
    !message.document?.file_id &&
    !message.sticker?.file_id &&
    photo!.width >= 80 &&
    photo!.height >= 80 &&
    photo!.width <= 640 &&
    photo!.height <= 640 &&
    photo!.width / photo!.height > 0.75 &&
    photo!.width / photo!.height < 1.33;

  return (
    /^(?:✅|✔|☑)+$/.test(normalizedText) ||
    /^(?:✅|✔|☑)+$/.test(normalizedStickerEmoji) ||
    stickerOnlyMessage ||
    squareSmallPhotoOnly
  );
}

function getImageFileIds(message: TelegramMessage) {
  const ids: string[] = [];
  const largestPhoto = largestTelegramPhoto(message);

  if (largestPhoto?.file_id) ids.push(largestPhoto.file_id);
  if (message.document?.file_id && message.document.mime_type?.startsWith("image/")) {
    ids.push(message.document.file_id);
  }

  return ids;
}

function mergeSourceMessages(
  ...messageLists: Array<TelegramStockSourceMessage[] | TelegramStockSourceMessage | null | undefined>
) {
  const messages = new Map<number, TelegramStockSourceMessage>();

  for (const list of messageLists) {
    const values = Array.isArray(list) ? list : list ? [list] : [];
    for (const message of values) {
      if (!Number.isFinite(message.messageId)) continue;
      messages.set(message.messageId, message);
    }
  }

  return [...messages.values()];
}

function sourceMessageFromTelegramMessage(
  message: TelegramMessage,
  text: string,
  imageFileIds = getImageFileIds(message),
  sourceMessageId = message.message_id
): TelegramStockSourceMessage | null {
  if (!sourceMessageId) return null;

  const trimmedText = text.trim();
  let kind: TelegramStockSourceMessageKind = imageFileIds.length ? "image" : "other";

  if (trimmedText) {
    if (extractSecretCode(trimmedText)) kind = "title";
    else if (looksLikePrivateNote(trimmedText)) kind = "private_note";
    else if (parseSellingPriceFromAccountText(trimmedText) !== null || parseMoney(trimmedText) !== null) kind = "selling_price";
    else kind = "other";
  }

  return { kind, messageId: sourceMessageId };
}

function parseMoney(value: string) {
  const match = value
    .replace(/,/g, "")
    .trim()
    .match(/^(?:buying\s*)?(?:selling\s*)?(?:price\s*:?\s*)?\$?\s*(\d+(?:\.\d{1,2})?)\s*\$?$/i);

  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function parseSellingPrice(value: string) {
  if (!/(?:\$|price|selling|sell)/i.test(value)) return null;
  return parseMoney(value);
}

function parseSellingPriceFromAccountText(value: string) {
  const explicit = value
    .replace(/,/g, "")
    .match(/(?:selling|sell|price)\s*:?\s*\$?\s*(\d+(?:\.\d{1,2})?)\s*\$?/i);
  if (explicit) {
    const amount = Number(explicit[1]);
    return Number.isFinite(amount) && amount >= 0 ? amount : null;
  }

  const dollarAmount = value
    .replace(/,/g, "")
    .match(/(?:^|\s)(?:\$+\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*\$+)(?:\s|$)/i);
  const amountText = dollarAmount?.[1] ?? dollarAmount?.[2];
  if (!amountText) return null;

  const amount = Number(amountText);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

function stripInlinePriceText(value: string) {
  return value
    .replace(/(?:selling|sell|price)\s*:?\s*\$?\s*\d+(?:\.\d{1,2})?\s*\$?/gi, "")
    .replace(/(?:^|\s)(?:\$+\s*\d+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?\s*\$+)(?=\s|$)/gi, " ")
    .trim();
}

function extractSecretCode(value: string) {
  // Old format: "RSL# 10". New RSL format: "A10" (short prefix, no #).
  // A no-# code is only accepted with a short 1-3 letter prefix so a line
  // like "Level 5" is not mistaken for a secret code.
  const match = value.match(/(?:^|\n)\s*(?:[^\w\n]{0,4}\s*)?([a-z]{1,8}\s*#\s*\d+|[a-z]{1,3}\s*\d+)\b/i);
  if (!match) return null;

  const raw = match[1];
  const normalized = raw.includes("#")
    ? raw.replace(/\s*#\s*/, "# ").replace(/\s+/g, " ").trim()
    : raw.replace(/\s+/g, "").trim();

  return cleanSecretCode(normalized.replace(/^[a-z]+/i, (prefix) => prefix.toUpperCase()));
}

function inferGameName(secretCode: string | null | undefined, categories: string[], sourceChatTitle?: string) {
  // The source chat is the reliable game signal when the code prefix is
  // ambiguous: RSL's new titles use the bare "A10" code.
  const sourceTitle = sourceChatTitle?.toLowerCase() ?? "";
  if (sourceTitle.includes("rsl")) return "RSL";
  if (sourceTitle.includes("mobile legend")) return "Mobile Legends";

  const prefix = secretCode?.match(/^([a-z]+)/i)?.[1]?.toUpperCase();
  if (!prefix) return categories[0] ?? "Mobile Legends";

  const aliases: Record<string, string> = {
    A: "RSL",
    COC: "Clash of Clans",
    ML: "Mobile Legends",
    MLBB: "Mobile Legends"
  };
  const preferred = aliases[prefix] ?? prefix;

  return (
    categories.find((category) => category.trim().toLowerCase() === preferred.toLowerCase()) ??
    categories.find((category) => category.trim().toLowerCase().startsWith(prefix.toLowerCase())) ??
    preferred
  );
}

function parseAccountText(value: string, categories: string[], sourceChatTitle?: string) {
  const cleaned = cleanStockText(stripInlinePriceText(value));
  const secretCode = extractSecretCode(cleaned);
  const accountTitle = secretCode ? stripSecretCodeFromTitle(cleaned, secretCode) : cleaned;

  return {
    accountTitle: accountTitle || cleaned,
    gameName: inferGameName(secretCode, categories, sourceChatTitle),
    secretCode
  };
}

function looksLikePrivateNote(value: string) {
  return /@|\)\(|gmail|outlook|hotmail|yahoo|password|pass|login|email|mail|id\s*:|user\s*:|uid/i.test(value);
}

function parseGroupBlock(block: TelegramGroupStockBlock, categories: string[]) {
  let accountTitle = "";
  let gameName = "";
  let note = "";
  let secretCode: string | null = null;
  let sellingPrice: number | undefined;

  for (const rawText of block.texts) {
    const text = cleanStockText(rawText);
    if (!text) continue;

    const inlineSellingPrice = parseSellingPriceFromAccountText(text);
    const standaloneMoney = parseMoney(text);
    if (typeof sellingPrice !== "number" && (inlineSellingPrice !== null || standaloneMoney !== null)) {
      sellingPrice = inlineSellingPrice ?? standaloneMoney ?? undefined;
    }

    if (extractSecretCode(text)) {
      const parsed = parseAccountText(text, categories, block.sourceChatTitle);
      accountTitle = parsed.accountTitle;
      gameName = parsed.gameName;
      secretCode = parsed.secretCode;
      continue;
    }

    if (looksLikePrivateNote(text)) {
      note = [note, text].filter(Boolean).join("\n");
    }
  }

  return {
    accountTitle,
    gameName: gameName || inferGameName(secretCode, categories, block.sourceChatTitle),
    imageFileIds: [...new Set(block.imageFileIds)].slice(0, 15),
    note: note || undefined,
    secretCode,
    sellingPrice
  };
}

function normalizeStockIdentity(value: string | null | undefined) {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

async function ensureGameCategory(gameName: string) {
  const categories = await listGameCategories();
  const existing = categories.find((category) => category.trim().toLowerCase() === gameName.trim().toLowerCase());
  if (existing) return existing;

  await addGameCategory(gameName);
  return gameName;
}

async function assertNoDuplicateStockAccount(secretCode: string | null | undefined, accountTitle: string) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("stock_accounts")
    .select("id,status,secret_code,account_title")
    .neq("status", "sold");

  if (error) throw new Error(error.message);

  const duplicate = findDuplicateStockAccount(data ?? [], secretCode, accountTitle);
  if (!duplicate) return;

  const requestedCode = normalizeStockIdentity(secretCode);
  const isCodeDuplicate = requestedCode && normalizeStockIdentity(duplicate.secret_code) === requestedCode;
  throw new Error(
    isCodeDuplicate
      ? "Duplicate stock account already exists with this secret code."
      : "Duplicate stock account already exists with this title."
  );
}

function findDuplicateStockAccount(
  accounts: Array<{ account_title: string | null; id: string; secret_code: string | null; status?: string | null }>,
  secretCode: string | null | undefined,
  accountTitle: string
) {
  const requestedCode = normalizeStockIdentity(secretCode);
  const requestedTitle = normalizeStockIdentity(accountTitle);
  return accounts.find((account) => {
    if (requestedCode && normalizeStockIdentity(account.secret_code) === requestedCode) return true;
    return normalizeStockIdentity(account.account_title) === requestedTitle;
  });
}

function isDuplicateStockAccountError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /duplicate stock account|stock_accounts_secret_code_key|duplicate key value/i.test(message);
}

async function isDuplicateStockAccount(secretCode: string | null | undefined, accountTitle: string) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("stock_accounts")
    .select("id,status,secret_code,account_title")
    .neq("status", "sold");

  if (error) throw new Error(error.message);
  return Boolean(findDuplicateStockAccount(data ?? [], secretCode, accountTitle));
}

function dhakaToday() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "Asia/Dhaka",
    year: "numeric"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function fileExtension(filePath: string) {
  const extension = filePath.split(".").pop()?.toLowerCase();
  return extension && /^[a-z0-9]+$/.test(extension) ? extension : "jpg";
}

async function optimizeTelegramImage(buffer: Buffer) {
  try {
    const optimized = await sharp(buffer, { animated: false })
      .rotate()
      .resize({
        fit: "inside",
        height: TELEGRAM_IMAGE_MAX_DIMENSION,
        width: TELEGRAM_IMAGE_MAX_DIMENSION,
        withoutEnlargement: true
      })
      .flatten({ background: "#ffffff" })
      .jpeg({
        mozjpeg: true,
        quality: TELEGRAM_IMAGE_QUALITY
      })
      .toBuffer();

    return {
      buffer: optimized,
      contentType: "image/jpeg",
      extension: "jpg"
    };
  } catch {
    return null;
  }
}

async function uploadTelegramImages(fileIds: string[]) {
  const token = botToken();
  const supabase = createAdminClient();
  const paths: string[] = [];

  for (const fileId of fileIds.slice(0, 15)) {
    const file = await callTelegramApi<{ file_path?: string }>("getFile", { file_id: fileId });
    if (!file.file_path) throw new Error("Telegram did not return an image file path.");

    const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
    if (!response.ok) throw new Error("Telegram image download failed.");

    const contentType = response.headers.get("content-type") ?? "image/jpeg";
    const originalExtension = fileExtension(file.file_path);
    const originalBuffer = Buffer.from(await response.arrayBuffer());
    const optimizedImage = contentType.startsWith("image/")
      ? await optimizeTelegramImage(originalBuffer)
      : null;
    const image = optimizedImage ?? {
      buffer: originalBuffer,
      contentType,
      extension: originalExtension
    };
    const storagePath = `telegram/${new Date().getFullYear()}/${randomUUID()}.${image.extension}`;

    const { error } = await supabase.storage
      .from("stock-images")
      .upload(storagePath, image.buffer, { contentType: image.contentType, upsert: false });

    if (error) throw new Error(`Image upload failed: ${error.message}`);

    paths.push(storagePath);
  }

  return paths;
}

function nextDraftStage(draft: TelegramStockDraft): TelegramStockDraft["stage"] {
  return missingApprovalFields(draft).length ? "collecting" : "ready_for_approval";
}

function missingApprovalFields(draft: TelegramStockDraft) {
  const missing: string[] = [];
  if (!draft.accountTitle) missing.push("title");
  if (!draft.imageFileIds.length) missing.push("image");
  if (!draft.note) missing.push("private note");
  return missing;
}

function nextDraftInstruction(draft: TelegramStockDraft) {
  const missing = missingApprovalFields(draft);
  const nextMissing = missing[0];

  if (!nextMissing) return "Ready. I will add this account automatically.";
  if (nextMissing === "title") return "Next: forward or send the account title with code, like ML# 1632 ...";
  if (nextMissing === "image") return "Next: forward or upload at least one account image.";
  if (nextMissing === "private note") return "Next: send Gmail/password private note.";
  return "Next: send the missing detail.";
}

function draftPreviewText(draft: TelegramStockDraft) {
  const missing = missingApprovalFields(draft);
  return [
    "Stock account preview",
    "",
    draft.secretCode ? `Code: ${draft.secretCode}` : "Code: missing",
    `Game: ${draft.gameName ?? "missing"}`,
    `Title: ${draft.accountTitle ?? "missing"}`,
    `Images: ${draft.imageFileIds.length}/15`,
    draft.note ? "Private note: saved" : "Private note: missing",
    typeof draft.sellingPrice === "number" ? `Selling price: $${draft.sellingPrice}` : "Selling price: not set",
    "Buying price: $0",
    "",
    missing.length ? `Missing: ${missing.join(", ")}` : null,
    nextDraftInstruction(draft)
  ].join("\n");
}

function draftPreviewMarkup() {
  return {
    inline_keyboard: [
      [
        { text: "Edit", callback_data: "stock:edit" },
        { text: "Delete", callback_data: "stock:delete" }
      ]
    ]
  };
}

function draftIncompleteMarkup() {
  return {
    inline_keyboard: [
      [{ text: "Delete draft", callback_data: "stock:delete" }]
    ]
  };
}

function draftEditMarkup() {
  return {
    inline_keyboard: [
      [
        { text: "Title", callback_data: "stock:edit:title" },
        { text: "Selling price", callback_data: "stock:edit:selling_price" }
      ],
      [
        { text: "Private note", callback_data: "stock:edit:private_note" }
      ],
      [
        { text: "Back", callback_data: "stock:edit:back" },
        { text: "Delete", callback_data: "stock:delete" }
      ]
    ]
  };
}

function groupQueueItemText(item: TelegramGroupStockQueueItem, index?: number, total?: number) {
  const missing = missingGroupQueueFields(item);
  return [
    typeof index === "number" && typeof total === "number" ? `Incomplete group account ${index + 1}/${total}` : "Incomplete group account",
    "",
    item.secretCode ? `Code: ${item.secretCode}` : "Code: missing",
    `Game: ${item.gameName}`,
    `Title: ${item.accountTitle}`,
    `Images: ${item.imageFileIds.length}/15`,
    item.note ? "Private note: saved" : "Private note: missing",
    typeof item.sellingPrice === "number" ? `Selling price: $${item.sellingPrice}` : "Selling price: not set",
    "Buying price: $0",
    item.sourceChatTitle ? `Source: ${item.sourceChatTitle}` : null,
    "",
    missing.length
      ? `Missing: ${missing.join(", ")}`
      : "Ready. I will add this account automatically."
  ]
    .filter(Boolean)
    .join("\n");
}

function missingGroupQueueNoticeText(item: TelegramGroupStockQueueItem) {
  const missing = missingGroupQueueFields(item);
  const label = item.secretCode || item.accountTitle || "unknown account";

  return [
    `Missing stock account: ${label}`,
    missing.length ? `Missing: ${missing.join(", ")}` : null,
    item.sourceChatTitle ? `Source: ${item.sourceChatTitle}` : null,
    "It stayed in review. Use the buttons below or /reviewmissing."
  ]
    .filter(Boolean)
    .join("\n");
}

function missingGroupQueueFields(item: TelegramGroupStockQueueItem) {
  const missing: string[] = [];
  if (!item.accountTitle) missing.push("title");
  if (!item.imageFileIds.length) missing.push("image");
  if (!item.note) missing.push("private note");
  return missing;
}

function groupQueueMarkup(item: TelegramGroupStockQueueItem, completeCount = 0) {
  const itemId = item.id;
  const isComplete = missingGroupQueueFields(item).length === 0;
  const firstRow = isComplete
    ? [
        { text: "Add now", callback_data: `group:approve:${itemId}` },
        { text: "Edit", callback_data: `group:editmenu:${itemId}` },
        { text: "Delete", callback_data: `group:skip:${itemId}` }
      ]
    : [
        { text: "Private note", callback_data: `group:edit:private_note:${itemId}` }
      ];
  const rows = [
    firstRow,
    [
      { text: "Selling price", callback_data: `group:edit:selling_price:${itemId}` },
      { text: "Title", callback_data: `group:edit:title:${itemId}` }
    ],
    [
      { text: "Use draft", callback_data: `group:review:${itemId}` },
      { text: "Delete", callback_data: `group:skip:${itemId}` }
    ]
  ];

  if (completeCount > 0) {
    rows.push([{ text: `Add complete (${completeCount})`, callback_data: "group:bulk" }]);
  }

  return {
    inline_keyboard: rows
  };
}

async function sendOrUpdateDraftPreview(chatId: number | string, draft: TelegramStockDraft) {
  const text = draftPreviewText(draft);
  const extra = { reply_markup: missingApprovalFields(draft).length ? draftIncompleteMarkup() : draftPreviewMarkup() };

  if (draft.previewMessageId) {
    const edited = await editTelegramMessageText(chatId, draft.previewMessageId, text, extra);
    if (edited) return draft;
  }

  const sent = await sendTelegramMessage(chatId, text, extra);
  return sent?.message_id ? { ...draft, previewMessageId: sent.message_id } : draft;
}

async function saveOrAutoAddDraft(chatId: number | string, key: string, draft: TelegramStockDraft) {
  const readyDraft: TelegramStockDraft = {
    ...draft,
    buyingPrice: 0,
    stage: nextDraftStage({ ...draft, buyingPrice: 0 }),
    updatedAt: new Date().toISOString()
  };

  if (missingApprovalFields(readyDraft).length) {
    const previewDraft = await sendOrUpdateDraftPreview(chatId, readyDraft);
    await saveDraft(key, previewDraft);
    return true;
  }

  try {
    const created = await createStockAccountFromDraft(readyDraft, 0);
    await saveDraft(key, null);
    if (readyDraft.groupQueueItemId) {
      await deleteGroupQueueItem(readyDraft.groupQueueItemId);
    }

    const successMessage = stockAddedMessage(created, readyDraft.sellingPrice);
    if (readyDraft.previewMessageId) {
      const edited = await editTelegramMessageText(chatId, readyDraft.previewMessageId, successMessage);
      if (!edited) await sendTelegramMessage(chatId, successMessage);
    } else {
      await sendTelegramMessage(chatId, successMessage);
    }
    return true;
  } catch (error) {
    const previewDraft = await sendOrUpdateDraftPreview(chatId, readyDraft);
    await saveDraft(key, previewDraft);
    await sendTelegramMessage(
      chatId,
      error instanceof Error ? `Could not add stock account: ${error.message}` : "Could not add stock account."
    );
    return true;
  }
}

async function pendingGroupQueueItems() {
  const queue = getGroupQueue(await getSettings());
  return Object.values(queue)
    .filter((item) => !isEmptyShellGroupQueueItem(item))
    .filter((item) => !isUnusableGroupQueueItem(item))
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

async function sendNextGroupQueueItem(chatId: number | string) {
  const items = await pendingGroupQueueItems();

  if (!items.length) {
    await sendTelegramMessage(chatId, "No missing group accounts are waiting for review.");
    return;
  }

  const item = items[0];
  const completeCount = items.filter((queueItem) => missingGroupQueueFields(queueItem).length === 0).length;
  await sendTelegramMessage(chatId, groupQueueItemText(item, 0, items.length), {
    reply_markup: groupQueueMarkup(item, completeCount)
  });
}

async function notifyAllowedUsersAboutGroupItem(item: TelegramGroupStockQueueItem) {
  const allowedUserIds = [...getAllowedUserIds()];
  const messageText = missingGroupQueueFields(item).length
    ? missingGroupQueueNoticeText(item)
    : groupQueueItemText(item);

  await Promise.all(
    allowedUserIds.map((allowedUserId) =>
      sendTelegramMessage(allowedUserId, messageText, {
        reply_markup: groupQueueMarkup(item)
      })
    )
  );
}

function stockAddedMessage(
  created: { secret_code: string | null; account_title: string },
  sellingPrice?: number,
  sourceChatTitle?: string
) {
  return [
    "Stock account added.",
    created.secret_code ? `Code: ${created.secret_code}` : null,
    `Title: ${created.account_title}`,
    "Buying: $0",
    typeof sellingPrice === "number" ? `Selling: $${sellingPrice}` : "Selling: not set",
    sourceChatTitle ? `Source: ${sourceChatTitle}` : null
  ]
    .filter(Boolean)
    .join("\n");
}

async function notifyAllowedUsersStockAdded(
  created: { secret_code: string | null; account_title: string },
  sellingPrice?: number,
  sourceChatTitle?: string
) {
  const allowedUserIds = [...getAllowedUserIds()];
  await Promise.all(
    allowedUserIds.map((allowedUserId) =>
      sendTelegramMessage(allowedUserId, stockAddedMessage(created, sellingPrice, sourceChatTitle))
    )
  );
}

async function notifyAllowedUsersText(messageText: string) {
  await Promise.all(
    [...getAllowedUserIds()].map((allowedUserId) => sendTelegramMessage(allowedUserId, messageText))
  );
}

async function notifyAllowedUsersImportError(error: unknown, context: string) {
  const message = error instanceof Error ? error.message : "Unknown error";
  await Promise.all(
    [...getAllowedUserIds()].map((allowedUserId) =>
      sendTelegramMessage(allowedUserId, `${context}: ${message}`)
    )
  );
}

function isMissingTelegramSourcesTableError(error: { code?: string; message?: string }) {
  const message = error.message ?? "";
  return error.code === "42P01" || message.includes("telegram_stock_sources") || message.includes("schema cache");
}

async function saveTelegramStockSources(stockAccountId: string, draft: TelegramStockDraft) {
  const sourceChatId = draft.sourceChatId ?? draft.chatId;
  const sourceMessages = mergeSourceMessages(draft.sourceMessages);
  if (!sourceChatId || !sourceMessages.length) return;

  const supabase = createAdminClient();
  const rows = sourceMessages.map((sourceMessage) => ({
    stock_account_id: stockAccountId,
    chat_id: String(sourceChatId),
    message_id: sourceMessage.messageId,
    message_kind: sourceMessage.kind,
    source_chat_title: draft.sourceChatTitle ?? null
  }));

  const { error } = await supabase
    .from("telegram_stock_sources")
    .upsert(rows, { onConflict: "chat_id,message_id" });

  if (error && !isMissingTelegramSourcesTableError(error)) {
    console.error("Could not save Telegram stock source mapping:", error.message);
  }
}

async function updateStockFromEditedTelegramMessage(message: TelegramMessage, text: string) {
  const chatId = message.chat?.id;
  const messageId = message.message_id;
  if (!chatId || !messageId || !text.trim()) return false;

  const supabase = createAdminClient();
  const { data: source, error: sourceError } = await supabase
    .from("telegram_stock_sources")
    .select("stock_account_id,message_kind,source_chat_title")
    .eq("chat_id", String(chatId))
    .eq("message_id", messageId)
    .limit(1)
    .maybeSingle<{ stock_account_id: string; message_kind: TelegramStockSourceMessageKind; source_chat_title: string | null }>();

  if (sourceError) {
    if (isMissingTelegramSourcesTableError(sourceError)) return false;
    throw new Error(sourceError.message);
  }

  if (!source) return false;

  const settingsCategories = await listGameCategories();
  const trimmedText = text.trim();
  const updates: { account_title?: string; game_name?: string; notes?: string; secret_code?: string | null; selling_price?: number } = {};

  if (source.message_kind === "title" || extractSecretCode(trimmedText)) {
    const parsed = parseAccountText(trimmedText, settingsCategories);
    updates.account_title = parsed.accountTitle;
    updates.game_name = await ensureGameCategory(parsed.gameName);
    updates.secret_code = parsed.secretCode;

    const inlineSellingPrice = parseSellingPriceFromAccountText(trimmedText);
    if (inlineSellingPrice !== null) updates.selling_price = inlineSellingPrice;
  } else if (source.message_kind === "selling_price") {
    const sellingPrice = parseSellingPriceFromAccountText(trimmedText) ?? parseMoney(trimmedText);
    if (sellingPrice === null) return false;
    updates.selling_price = sellingPrice;
  } else if (source.message_kind === "private_note") {
    updates.notes = trimmedText;
  } else {
    const sellingPrice = parseSellingPriceFromAccountText(trimmedText) ?? parseMoney(trimmedText);
    if (sellingPrice !== null) updates.selling_price = sellingPrice;
  }

  if (!Object.keys(updates).length) return false;

  const { data: updated, error: updateError } = await supabase
    .from("stock_accounts")
    .update(updates)
    .eq("id", source.stock_account_id)
    .neq("status", "sold")
    .select("id,secret_code,account_title,selling_price")
    .maybeSingle<{ id: string; secret_code: string | null; account_title: string; selling_price: number | null }>();

  if (updateError) throw new Error(updateError.message);
  if (!updated) return false;

  revalidatePath("/stock-accounts");
  revalidatePath(`/stock-accounts/${updated.id}`);
  revalidatePath("/");

  const lines = [
    "Stock account updated from edited Telegram message.",
    updated.secret_code ? `Code: ${updated.secret_code}` : null,
    `Title: ${updated.account_title}`,
    typeof updated.selling_price === "number" ? `Selling: $${updated.selling_price}` : "Selling: not set",
    source.source_chat_title ? `Source: ${source.source_chat_title}` : null
  ]
    .filter(Boolean)
    .join("\n");

  await Promise.all([...getAllowedUserIds()].map((allowedUserId) => sendTelegramMessage(allowedUserId, lines)));
  return true;
}

function updateGroupQueueItemFromTelegramMessage(
  item: TelegramGroupStockQueueItem,
  message: TelegramMessage,
  text: string,
  categories: string[]
) {
  const now = new Date().toISOString();
  const imageFileIds = getImageFileIds(message);
  const sourceMessage = sourceMessageFromTelegramMessage(message, text, imageFileIds);
  const trimmedText = cleanStockText(text);
  let nextItem: TelegramGroupStockQueueItem = {
    ...item,
    imageFileIds: [...new Set([...item.imageFileIds, ...imageFileIds])].slice(0, 15),
    sourceMessages: mergeSourceMessages(item.sourceMessages, sourceMessage),
    updatedAt: now
  };

  if (!trimmedText) return nextItem;

  const inlineSellingPrice = parseSellingPriceFromAccountText(trimmedText);
  const standaloneMoney = parseMoney(trimmedText);
  if (typeof nextItem.sellingPrice !== "number" && (inlineSellingPrice !== null || standaloneMoney !== null)) {
    nextItem = {
      ...nextItem,
      sellingPrice: inlineSellingPrice ?? standaloneMoney ?? undefined
    };
  }

  if (extractSecretCode(trimmedText)) {
    const parsed = parseAccountText(trimmedText, categories, message.chat?.title ?? message.chat?.username);
    return {
      ...nextItem,
      accountTitle: parsed.accountTitle,
      gameName: parsed.gameName,
      secretCode: parsed.secretCode
    };
  }

  if (looksLikePrivateNote(trimmedText)) {
    return {
      ...nextItem,
      note: trimmedText
    };
  }

  return nextItem;
}

async function updateGroupQueueFromEditedTelegramMessage(message: TelegramMessage, text: string) {
  if (!isGroupChat(message)) return false;

  const chatId = message.chat?.id;
  const messageId = message.message_id;
  if (!chatId || !messageId) return false;

  const settings = await getSettings();
  const queue = getGroupQueue(settings);
  const item = Object.values(queue).find(
    (queueItem) =>
      queueItem.sourceMessageId === messageId ||
      queueItem.sourceMessages?.some((sourceMessage) => sourceMessage.messageId === messageId)
  );

  if (!item) return false;

  const settingsCategories = Array.isArray(settings?.game_categories) ? settings.game_categories : [];
  const nextItem = updateGroupQueueItemFromTelegramMessage(item, message, text, settingsCategories);

  if (!missingGroupQueueFields(nextItem).length) {
    try {
      const created = await createStockAccountFromGroupQueueItem(nextItem, String(chatId), "group-edit");
      await deleteGroupQueueItem(nextItem.id);
      await notifyAllowedUsersStockAdded(created, nextItem.sellingPrice, nextItem.sourceChatTitle);
      return true;
    } catch (error) {
      await saveGroupQueueItem(nextItem);
      await notifyAllowedUsersImportError(error, "Could not auto-add edited missing stock account");
      return true;
    }
  }

  await saveGroupQueueItem(nextItem);
  await notifyAllowedUsersAboutGroupItem(nextItem);
  return true;
}

async function createStockAccountFromDraft(draft: TelegramStockDraft, buyingPrice = 0) {
  if (!draft.accountTitle) throw new Error("Account title is missing.");
  if (!draft.imageFileIds.length) throw new Error("At least one account image is required.");

  const gameName = await ensureGameCategory(draft.gameName ?? inferGameName(draft.secretCode, await listGameCategories()));
  await assertNoDuplicateStockAccount(draft.secretCode, draft.accountTitle);

  const imagePaths = await uploadTelegramImages(draft.imageFileIds);
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from("stock_accounts")
    .insert({
      account_title: draft.accountTitle,
      buying_price: buyingPrice,
      game_name: gameName,
      image_url: null,
      image_urls: [],
      image_path: imagePaths[0] ?? null,
      image_paths: imagePaths,
      notes: draft.note ?? null,
      purchase_date: dhakaToday(),
      purchase_source: "Telegram",
      secret_code: draft.secretCode,
      selling_price: draft.sellingPrice ?? null,
      status: "available"
    })
    .select("id,secret_code,account_title")
    .single<{ id: string; secret_code: string | null; account_title: string }>();

  if (error) throw new Error(error.message);

  await saveTelegramStockSources(data.id, draft);

  revalidatePath("/stock-accounts");
  revalidatePath(`/stock-accounts/${data.id}`);
  revalidatePath("/");

  return data;
}

async function createStockAccountFromGroupQueueItem(item: TelegramGroupStockQueueItem, chatId: number | string, userId: string) {
  const missing = missingGroupQueueFields(item);
  if (missing.length) {
    throw new Error(`Missing: ${missing.join(", ")}`);
  }

  const draft: TelegramStockDraft = {
    accountTitle: item.accountTitle,
    buyingPrice: 0,
    chatId: String(chatId),
    createdAt: item.createdAt,
    gameName: item.gameName,
    groupQueueItemId: item.id,
    id: randomUUID(),
    imageFileIds: item.imageFileIds,
    mediaGroupId: item.mediaGroupId,
    note: item.note,
    secretCode: item.secretCode,
    sellingPrice: item.sellingPrice,
    sourceChatId: item.sourceChatId,
    sourceChatTitle: item.sourceChatTitle,
    sourceMessages: mergeSourceMessages(item.sourceMessages, item.sourceMessageId ? { kind: "other", messageId: item.sourceMessageId } : null),
    stage: "ready_for_approval",
    updatedAt: new Date().toISOString(),
    userId
  };

  return createStockAccountFromDraft(draft, 0);
}

async function approveCompleteGroupQueueItems(chatId: number | string, userId: string, limit = 5) {
  const removedUnusable = await pruneUnusableGroupQueueItems();
  const queueItems = await pendingGroupQueueItems();
  const completeItems = queueItems.filter((item) => missingGroupQueueFields(item).length === 0);
  const selectedItems = completeItems.slice(0, limit);
  const nextIncomplete = queueItems.find((item) => missingGroupQueueFields(item).length > 0);
  const failures: string[] = [];
  const skippedExisting: string[] = [];
  let added = 0;

  for (const item of selectedItems) {
    try {
      await createStockAccountFromGroupQueueItem(item, chatId, userId);
      await deleteGroupQueueItem(item.id);
      added += 1;
    } catch (error) {
      if (isDuplicateStockAccountError(error)) {
        await deleteGroupQueueItem(item.id);
        skippedExisting.push(item.secretCode ?? item.accountTitle);
        continue;
      }

      failures.push(
        `${item.secretCode ?? item.accountTitle}: ${
          error instanceof Error ? error.message : "could not add"
        }`
      );
    }
  }

  const remainingComplete = Math.max(0, completeItems.length - selectedItems.length);
  return {
    added,
    failures,
    incompleteWaiting: queueItems.length - completeItems.length,
    nextIncompleteMissing: nextIncomplete ? missingGroupQueueFields(nextIncomplete) : [],
    remainingComplete,
    removedUnusable,
    skippedExisting
  };
}

function findGroupQueueDuplicate(
  queue: Record<string, TelegramGroupStockQueueItem>,
  sourceChatId: number | string | undefined,
  mediaGroupId: string | undefined,
  secretCode: string | null | undefined,
  accountTitle: string
) {
  const requestedCode = normalizeStockIdentity(secretCode);
  const requestedTitle = normalizeStockIdentity(accountTitle);
  const source = sourceChatId ? String(sourceChatId) : "";

  return Object.values(queue).find((item) => {
    if (source && mediaGroupId && item.sourceChatId === source && item.mediaGroupId === mediaGroupId) return true;
    if (requestedCode && normalizeStockIdentity(item.secretCode) === requestedCode) return true;
    return normalizeStockIdentity(item.accountTitle) === requestedTitle;
  });
}

async function handleStockBlockMessage(
  message: TelegramMessage,
  text: string,
  source: {
    blockKey: string;
    sourceChatId: string;
    sourceChatTitle?: string;
    sourceMessageId?: number;
  }
) {
  const imageFileIds = getImageFileIds(message);
  const settings = await getSettings();
  const queue = getGroupQueue(settings);
  const now = new Date().toISOString();
  const sourceChatId = source.sourceChatId;
  const sourceChatTitle = source.sourceChatTitle;
  const sourceMessageId = source.sourceMessageId ?? message.message_id;
  const mediaGroupId = message.media_group_id;

  if (!sourceChatId) return false;

  const blockKey = source.blockKey;

  if (isCheckmarkSeparator(message, text)) {
    await flushBlockFragments(blockKey, { sourceChatId, sourceChatTitle });
    return true;
  }

  if (isGroupStockFragment(text, imageFileIds) || (await hasOpenBlockFragments(blockKey))) {
    await insertBlockFragment(
      blockKey,
      { sourceChatId, sourceChatTitle, sourceMessageId },
      message,
      text,
      imageFileIds
    );
    return true;
  }

  if (!text && imageFileIds.length && mediaGroupId) {
    const existingItem = Object.values(queue).find(
      (item) => item.sourceChatId === sourceChatId && item.mediaGroupId === mediaGroupId
    );

    if (!existingItem) return false;

    await saveGroupQueueItem({
      ...existingItem,
      imageFileIds: [...new Set([...existingItem.imageFileIds, ...imageFileIds])].slice(0, 15),
      sourceMessages: mergeSourceMessages(existingItem.sourceMessages, sourceMessageFromTelegramMessage(message, text, imageFileIds, sourceMessageId)),
      updatedAt: now
    });
    return true;
  }

  const secretCode = text ? extractSecretCode(text) : null;
  if (!secretCode) return false;

  const settingsCategories = Array.isArray(settings?.game_categories) ? settings.game_categories : [];
  const parsed = parseAccountText(text, settingsCategories, sourceChatTitle);
  const duplicateStock = await isDuplicateStockAccount(parsed.secretCode, parsed.accountTitle);
  if (duplicateStock) return true;

  const duplicateQueueItem = findGroupQueueDuplicate(
    queue,
    sourceChatId,
    mediaGroupId,
    parsed.secretCode,
    parsed.accountTitle
  );
  const sellingPrice = parseSellingPriceFromAccountText(text);
  const item: TelegramGroupStockQueueItem = {
    accountTitle: parsed.accountTitle,
    buyingPrice: 0,
    createdAt: duplicateQueueItem?.createdAt ?? now,
    gameName: parsed.gameName,
    id: duplicateQueueItem?.id ?? randomUUID(),
    imageFileIds: [...new Set([...(duplicateQueueItem?.imageFileIds ?? []), ...imageFileIds])].slice(0, 15),
    mediaGroupId,
    secretCode: parsed.secretCode,
    sellingPrice: sellingPrice ?? duplicateQueueItem?.sellingPrice,
    sourceChatId,
    sourceChatTitle,
    sourceMessageId,
    sourceMessages: mergeSourceMessages(duplicateQueueItem?.sourceMessages, sourceMessageFromTelegramMessage(message, text, imageFileIds, sourceMessageId)),
    status: "pending",
    updatedAt: now
  };

  if (missingGroupQueueFields(item).length === 0) {
    try {
      const created = await createStockAccountFromGroupQueueItem(item, sourceChatId, "group-auto");
      if (duplicateQueueItem) {
        await deleteGroupQueueItem(duplicateQueueItem.id);
      }
      await notifyAllowedUsersStockAdded(created, item.sellingPrice, item.sourceChatTitle);
      return true;
    } catch (error) {
      await saveGroupQueueItem(item);
      if (!duplicateQueueItem) {
        await Promise.all(
          [...getAllowedUserIds()].map((allowedUserId) =>
            sendTelegramMessage(
              allowedUserId,
              error instanceof Error ? `Could not auto-add stock account: ${error.message}` : "Could not auto-add stock account."
            )
          )
        );
      }
      return true;
    }
  }

  await saveGroupQueueItem(item);

  if (!duplicateQueueItem) {
    await notifyAllowedUsersAboutGroupItem(item);
  }

  return true;
}

async function handleGroupStockMessage(message: TelegramMessage, text: string) {
  if (!isGroupChat(message)) return false;

  const sourceChatId = message.chat?.id;
  if (!sourceChatId) return false;

  return handleStockBlockMessage(message, text, {
    blockKey: groupBlockKey(sourceChatId),
    sourceChatId: String(sourceChatId),
    sourceChatTitle: message.chat?.title ?? message.chat?.username,
    sourceMessageId: message.message_id
  });
}

// Repairs a queued stock item that is missing only its title: when the user
// privately forwards the original title message (e.g. "A10") from the source
// group, the forwarded message id matches the queued item's stored source
// message id, so the title can be filled in and the item added if complete.
// Queue items do not store the raw title text, so the parser fix alone
// cannot repair items that were queued before it.
async function repairQueueItemTitleFromForwardedMessage(
  message: TelegramMessage,
  text: string,
  forwardSource: { chatId?: string; messageId?: number; title?: string } | null,
  privateChatId: number | string
) {
  if (!forwardSource?.messageId || !text) return false;

  const secretCode = extractSecretCode(text);
  if (!secretCode) return false;

  const settings = await getSettings();
  const queue = getGroupQueue(settings);
  const item = Object.values(queue).find(
    (queueItem) =>
      missingGroupQueueFields(queueItem).includes("title") &&
      (!forwardSource.chatId || !queueItem.sourceChatId || queueItem.sourceChatId === forwardSource.chatId) &&
      queueItem.sourceMessages?.some((sourceMessage) => sourceMessage.messageId === forwardSource.messageId)
  );
  if (!item) return false;

  const settingsCategories = Array.isArray(settings?.game_categories) ? settings.game_categories : [];
  const parsed = parseAccountText(text, settingsCategories, forwardSource.title ?? item.sourceChatTitle);
  const nextItem: TelegramGroupStockQueueItem = {
    ...item,
    accountTitle: parsed.accountTitle,
    gameName: parsed.gameName,
    secretCode: parsed.secretCode,
    updatedAt: new Date().toISOString()
  };

  if (missingGroupQueueFields(nextItem).length === 0) {
    try {
      const created = await createStockAccountFromGroupQueueItem(nextItem, String(privateChatId), "private-recovery-repair");
      await deleteGroupQueueItem(nextItem.id);
      await notifyAllowedUsersStockAdded(created, nextItem.sellingPrice, nextItem.sourceChatTitle);
      return true;
    } catch (error) {
      await saveGroupQueueItem(nextItem);
      await notifyAllowedUsersImportError(error, "Could not add repaired missing stock account");
      return true;
    }
  }

  await saveGroupQueueItem(nextItem);
  return true;
}

async function handlePrivateRecoveryMessage(message: TelegramMessage, text: string) {
  if (!isPrivateChat(message)) return false;

  const privateChatId = message.chat?.id;
  if (!privateChatId) return false;

  const forwardSource = getForwardSource(message);
  const sourceChatId = forwardSource?.chatId ?? String(privateChatId);
  const blockKey = privateRecoveryBlockKey(sourceChatId, privateChatId);
  const imageFileIds = getImageFileIds(message);
  if (text.startsWith("/")) return false;

  if (await repairQueueItemTitleFromForwardedMessage(message, text, forwardSource, privateChatId)) {
    return true;
  }

  if (isCheckmarkSeparator(message, text)) {
    await flushPrivateRecoveryFragments(privateChatId);
    // The checkmark also opens the next recovery block. The marker fragment
    // makes following forwards route here even when Telegram hides the
    // forward origin, instead of falling into the draft flow.
    await insertBlockFragment(
      privateRecoveryBlockKey(privateChatId, privateChatId),
      { sourceChatId: String(privateChatId), sourceChatTitle: "Telegram private recovery" },
      message,
      "",
      []
    );
    return true;
  }

  const hasOpenRecoveryContent = await hasOpenPrivateRecoveryContent(privateChatId);
  const shouldHandle =
    hasOpenRecoveryContent || Boolean(forwardSource && isGroupStockFragment(text, imageFileIds));

  if (!shouldHandle) return false;

  return handleStockBlockMessage(message, text, {
    blockKey,
    sourceChatId,
    sourceChatTitle: forwardSource?.title ?? "Telegram private recovery",
    sourceMessageId: forwardSource?.messageId ?? message.message_id
  });
}

async function applyDraftEdit(chatId: number | string, key: string, draft: TelegramStockDraft, text: string, settingsCategories: string[]) {
  const now = new Date().toISOString();
  let nextDraft: TelegramStockDraft | null = null;

  if (draft.editingField === "title") {
    const parsed = parseAccountText(text, settingsCategories, draft.sourceChatTitle);
    nextDraft = {
      ...draft,
      accountTitle: parsed.accountTitle,
      editingField: null,
      gameName: parsed.gameName,
      secretCode: parsed.secretCode,
      updatedAt: now
    };
  }

  if (draft.editingField === "private_note") {
    const note = text.trim();
    if (!note) {
      await sendTelegramMessage(chatId, "Please send the Gmail/password private note.");
      return true;
    }

    nextDraft = {
      ...draft,
      editingField: null,
      note,
      updatedAt: now
    };
  }

  if (draft.editingField === "selling_price") {
    const sellingPrice = parseMoney(text);
    if (sellingPrice === null) {
      await sendTelegramMessage(chatId, "Please send a valid selling price, like 15$ or $15.");
      return true;
    }

    nextDraft = {
      ...draft,
      editingField: null,
      sellingPrice,
      updatedAt: now
    };
  }

  if (draft.editingField === "buying_price") {
    const buyingPrice = parseMoney(text);
    if (buyingPrice === null) {
      await sendTelegramMessage(chatId, "Please send a valid buying price, like 10 or $10.");
      return true;
    }

    nextDraft = {
      ...draft,
      buyingPrice,
      editingField: null,
      updatedAt: now
    };
  }

  if (!nextDraft) return false;

  return saveOrAutoAddDraft(chatId, key, {
    ...nextDraft,
    buyingPrice: 0,
    stage: nextDraftStage({ ...nextDraft, buyingPrice: 0 })
  });
}

async function applyGroupQueueEdit(chatId: number | string, userId: string, text: string) {
  const key = queueEditKey(chatId, userId);
  const edit = await getGroupQueueEdit(key);
  if (!edit) return false;

  const settings = await getSettings();
  const item = getGroupQueue(settings)[edit.itemId];
  if (!item) {
    await saveGroupQueueEdit(key, null);
    await sendTelegramMessage(chatId, "That missing account is no longer in the review queue.");
    return true;
  }

  const now = new Date().toISOString();
  let nextItem: TelegramGroupStockQueueItem | null = null;

  if (edit.field === "title") {
    const parsed = parseAccountText(text, Array.isArray(settings?.game_categories) ? settings.game_categories : [], item.sourceChatTitle);
    nextItem = {
      ...item,
      accountTitle: parsed.accountTitle,
      gameName: parsed.gameName,
      secretCode: parsed.secretCode,
      updatedAt: now
    };
  }

  if (edit.field === "private_note") {
    const note = text.trim();
    if (!note) {
      await sendTelegramMessage(chatId, "Please send the Gmail/password private note.");
      return true;
    }

    nextItem = {
      ...item,
      note,
      updatedAt: now
    };
  }

  if (edit.field === "selling_price") {
    const sellingPrice = parseMoney(text);
    if (sellingPrice === null) {
      await sendTelegramMessage(chatId, "Please send a valid selling price, like 15$ or $15.");
      return true;
    }

    nextItem = {
      ...item,
      sellingPrice,
      updatedAt: now
    };
  }

  if (edit.field === "buying_price") {
    const buyingPrice = parseMoney(text);
    if (buyingPrice === null) {
      await sendTelegramMessage(chatId, "Please send a valid buying price, like 10 or $10.");
      return true;
    }

    nextItem = {
      ...item,
      buyingPrice,
      updatedAt: now
    };
  }

  if (!nextItem) return false;

  nextItem = {
    ...nextItem,
    buyingPrice: 0
  };
  await saveGroupQueueEdit(key, null);

  if (!missingGroupQueueFields(nextItem).length) {
    try {
      const created = await createStockAccountFromGroupQueueItem(nextItem, chatId, userId);
      await deleteGroupQueueItem(nextItem.id);
      await sendTelegramMessage(chatId, stockAddedMessage(created, nextItem.sellingPrice, nextItem.sourceChatTitle));
      await sendNextGroupQueueItem(chatId);
      return true;
    } catch (error) {
      await saveGroupQueueItem(nextItem);
      await sendTelegramMessage(
        chatId,
        error instanceof Error ? `Could not add stock account: ${error.message}` : "Could not add stock account."
      );
      return true;
    }
  }

  await saveGroupQueueItem(nextItem);
  const completeCount = (await pendingGroupQueueItems()).filter(
    (queueItem) => missingGroupQueueFields(queueItem).length === 0
  ).length;
  await sendTelegramMessage(chatId, groupQueueItemText(nextItem), {
    reply_markup: groupQueueMarkup(nextItem, completeCount)
  });
  return true;
}

async function handleStockDraftMessage(chatId: number | string, userId: string, message: TelegramMessage, text: string) {
  const key = draftKey(chatId, userId);
  const imageFileIds = getImageFileIds(message);
  const settingsCategories = await listGameCategories();
  const existingDraft = await getDraft(key);
  const now = new Date().toISOString();

  if (existingDraft?.editingField) {
    return applyDraftEdit(chatId, key, existingDraft, text, settingsCategories);
  }

  if (imageFileIds.length || (text && extractSecretCode(text))) {
    const parsed = text ? parseAccountText(text, settingsCategories) : null;
    let draft: TelegramStockDraft = {
      id: existingDraft?.id ?? randomUUID(),
      accountTitle: parsed?.accountTitle ?? existingDraft?.accountTitle,
      buyingPrice: 0,
      chatId: String(chatId),
      createdAt: existingDraft?.createdAt ?? now,
      gameName: parsed?.gameName ?? existingDraft?.gameName,
      imageFileIds: [...new Set([...(existingDraft?.imageFileIds ?? []), ...imageFileIds])].slice(0, 15),
      mediaGroupId: message.media_group_id ?? existingDraft?.mediaGroupId,
      note: existingDraft?.note,
      previewMessageId: existingDraft?.previewMessageId,
      secretCode: parsed?.secretCode ?? existingDraft?.secretCode,
      sellingPrice: existingDraft?.sellingPrice,
      sourceMessages: mergeSourceMessages(existingDraft?.sourceMessages, sourceMessageFromTelegramMessage(message, text, imageFileIds)),
      stage: "collecting",
      updatedAt: now,
      userId
    };

    draft = { ...draft, stage: nextDraftStage(draft) };
    return saveOrAutoAddDraft(chatId, key, draft);
  }

  if (existingDraft) {
    const sellingPrice = /(?:price|selling|sell)/i.test(text) ? parseSellingPrice(text) : null;
    if (sellingPrice !== null) {
      let draft: TelegramStockDraft = {
        ...existingDraft,
        buyingPrice: 0,
        sellingPrice,
        sourceMessages: mergeSourceMessages(existingDraft.sourceMessages, sourceMessageFromTelegramMessage(message, text, imageFileIds)),
        updatedAt: now
      };
      draft = { ...draft, stage: nextDraftStage(draft) };
      return saveOrAutoAddDraft(chatId, key, draft);
    }

    const note = [existingDraft.note, text]
      .filter(Boolean)
      .join("\n")
      .trim();
    let draft: TelegramStockDraft = {
      ...existingDraft,
      buyingPrice: 0,
      note,
      sourceMessages: mergeSourceMessages(existingDraft.sourceMessages, sourceMessageFromTelegramMessage(message, text, imageFileIds)),
      updatedAt: now
    };
    draft = { ...draft, stage: nextDraftStage(draft) };
    return saveOrAutoAddDraft(chatId, key, draft);
  }

  return false;
}

async function startStockDraft(chatId: number | string, userId: string) {
  const key = draftKey(chatId, userId);
  const existingDraft = await getDraft(key);
  const now = new Date().toISOString();
  let draft: TelegramStockDraft = existingDraft ?? {
    id: randomUUID(),
    chatId: String(chatId),
    createdAt: now,
    buyingPrice: 0,
    imageFileIds: [],
    stage: "collecting",
    updatedAt: now,
    userId
  };

  draft = {
    ...draft,
    stage: nextDraftStage(draft),
    updatedAt: now
  };
  await saveOrAutoAddDraft(chatId, key, draft);
}

async function createDraftFromGroupQueueItem(chatId: number | string, userId: string, item: TelegramGroupStockQueueItem) {
  const now = new Date().toISOString();
  let draft: TelegramStockDraft = {
    accountTitle: item.accountTitle,
    buyingPrice: 0,
    chatId: String(chatId),
    createdAt: now,
    gameName: item.gameName,
    groupQueueItemId: item.id,
    id: randomUUID(),
    imageFileIds: item.imageFileIds,
    mediaGroupId: item.mediaGroupId,
    note: item.note,
    secretCode: item.secretCode,
    sellingPrice: item.sellingPrice,
    sourceChatId: item.sourceChatId,
    sourceChatTitle: item.sourceChatTitle,
    sourceMessages: mergeSourceMessages(item.sourceMessages, item.sourceMessageId ? { kind: "other", messageId: item.sourceMessageId } : null),
    stage: "collecting",
    updatedAt: now,
    userId
  };

  draft = {
    ...draft,
    stage: nextDraftStage(draft)
  };
  return saveOrAutoAddDraft(chatId, draftKey(chatId, userId), draft);
}

async function handleStockCallback(callback: TelegramCallbackQuery, chatId: number | string, userId: string) {
  const key = draftKey(chatId, userId);
  const draft = await getDraft(key);

  if (callback.data?.startsWith("group:")) {
    const [, action, fieldOrItemId, maybeItemId] = callback.data.split(":");

    if (action === "bulk") {
      await answerTelegramCallback(callback.id, "Adding complete accounts...");
      await flushOpenGroupBlocks(false);
      const result = await approveCompleteGroupQueueItems(chatId, userId);
      const lines = [
        `Bulk add finished.`,
        `Added: ${result.added}`,
        result.removedUnusable ? `Removed unusable fragments: ${result.removedUnusable}` : null,
        result.remainingComplete ? `Complete accounts still waiting: ${result.remainingComplete}` : null,
        result.failures.length ? `Errors:\n${result.failures.slice(0, 3).join("\n")}` : null
      ]
        .filter(Boolean)
        .join("\n");
      if (callback.message?.message_id) {
        await editTelegramMessageText(chatId, callback.message.message_id, lines);
      } else {
        await sendTelegramMessage(chatId, lines);
      }
      await sendNextGroupQueueItem(chatId);
      return;
    }

    const itemId = action === "edit" ? maybeItemId : fieldOrItemId;
    const item = itemId ? getGroupQueue(await getSettings())[itemId] : null;

    if (!item) {
      await answerTelegramCallback(callback.id, "This missing account is no longer available.");
      await sendNextGroupQueueItem(chatId);
      return;
    }

    if (action === "skip") {
      await deleteGroupQueueItem(item.id);
      await answerTelegramCallback(callback.id, "Skipped.");
      if (callback.message?.message_id) {
        await editTelegramMessageText(chatId, callback.message.message_id, "Missing account skipped.");
      }
      await sendNextGroupQueueItem(chatId);
      return;
    }

    if (action === "approve") {
      const missing = missingGroupQueueFields(item);
      if (missing.length) {
        await answerTelegramCallback(callback.id, `Missing: ${missing.join(", ")}`);
        return;
      }

      try {
        const created = await createStockAccountFromGroupQueueItem(item, chatId, userId);
        await deleteGroupQueueItem(item.id);
        await answerTelegramCallback(callback.id, "Stock account added.");
        const successMessage = [
          "Stock account added.",
          created.secret_code ? `Code: ${created.secret_code}` : null,
          `Title: ${created.account_title}`,
          "Buying: $0",
          typeof item.sellingPrice === "number" ? `Selling: $${item.sellingPrice}` : "Selling: not set"
        ]
          .filter(Boolean)
          .join("\n");

        if (callback.message?.message_id) {
          await editTelegramMessageText(chatId, callback.message.message_id, successMessage);
        } else {
          await sendTelegramMessage(chatId, successMessage);
        }
        await sendNextGroupQueueItem(chatId);
      } catch (error) {
        await answerTelegramCallback(callback.id, "Could not add stock account.");
        await sendTelegramMessage(
          chatId,
          error instanceof Error ? `Could not add stock account: ${error.message}` : "Could not add stock account."
        );
      }
      return;
    }

    if (action === "editmenu") {
      await answerTelegramCallback(callback.id, "Choose what to edit.");
      if (callback.message?.message_id) {
        await editTelegramMessageText(chatId, callback.message.message_id, `${groupQueueItemText(item)}\n\nChoose one field to edit.`, {
          reply_markup: groupQueueMarkup(item)
        });
      }
      return;
    }

    if (action === "edit") {
      const editableFields: Record<string, TelegramGroupQueueEditField> = {
        private_note: "private_note",
        selling_price: "selling_price",
        title: "title"
      };
      const field = editableFields[fieldOrItemId];

      if (!field) {
        await answerTelegramCallback(callback.id);
        return;
      }

      await saveGroupQueueEdit(queueEditKey(chatId, userId), {
        chatId: String(chatId),
        createdAt: new Date().toISOString(),
        field,
        itemId: item.id,
        userId
      });
      await answerTelegramCallback(callback.id, "Send the new value.");
      const labels: Record<TelegramGroupQueueEditField, string> = {
        buying_price: "buying price",
        private_note: "private note",
        selling_price: "selling price, like 15$ or $15",
        title: "title with code, like ML# 1632 ..."
      };
      await sendTelegramMessage(chatId, `Send the new ${labels[field]} for ${item.secretCode ?? item.accountTitle}.`);
      return;
    }

    if (action === "review") {
      await createDraftFromGroupQueueItem(chatId, userId, item);
      await answerTelegramCallback(callback.id, "Added to private draft.");
      if (callback.message?.message_id) {
        await editTelegramMessageText(chatId, callback.message.message_id, "Moved to private flow. Complete accounts are added automatically.");
      }
      return;
    }

    await answerTelegramCallback(callback.id);
    return;
  }

  if (!draft) {
    await answerTelegramCallback(callback.id, "No active stock draft.");
    await sendTelegramMessage(chatId, "No active stock draft. Use /addgame and forward account details again.");
    return;
  }

  if (callback.data?.startsWith("stock:edit:")) {
    const field = callback.data.replace("stock:edit:", "");

    if (field === "back") {
      await answerTelegramCallback(callback.id);
      const updatedDraft = await sendOrUpdateDraftPreview(chatId, {
        ...draft,
        editingField: null,
        stage: nextDraftStage(draft),
        updatedAt: new Date().toISOString()
      });
      await saveDraft(key, updatedDraft);
      return;
    }

    const editableFields: Record<string, NonNullable<TelegramStockDraft["editingField"]>> = {
      private_note: "private_note",
      selling_price: "selling_price",
      title: "title"
    };
    const editingField = editableFields[field];

    if (!editingField) {
      await answerTelegramCallback(callback.id);
      return;
    }

    const updatedDraft: TelegramStockDraft = {
      ...draft,
      editingField,
      updatedAt: new Date().toISOString()
    };
    await saveDraft(key, updatedDraft);
    await answerTelegramCallback(callback.id, "Send the new value.");
    const labels: Record<NonNullable<TelegramStockDraft["editingField"]>, string> = {
      buying_price: "buying price",
      private_note: "private note",
      selling_price: "selling price, like 15$ or $15",
      title: "title with code, like ML# 1632 ..."
    };
    await sendTelegramMessage(chatId, `Send the new ${labels[editingField]}.`);
    return;
  }

  if (callback.data === "stock:delete") {
    await saveDraft(key, null);
    await answerTelegramCallback(callback.id, "Draft deleted.");
    if (draft.previewMessageId) {
      await editTelegramMessageText(chatId, draft.previewMessageId, "Stock draft deleted.");
    } else {
      await sendTelegramMessage(chatId, "Stock draft deleted.");
    }
    return;
  }

  if (callback.data === "stock:edit") {
    await answerTelegramCallback(callback.id, "Choose what to edit.");
    const updatedDraft: TelegramStockDraft = {
      ...draft,
      editingField: null,
      updatedAt: new Date().toISOString()
    };
    await saveDraft(key, updatedDraft);
    const editText = `${draftPreviewText(updatedDraft)}\n\nChoose one field to edit.`;
    if (draft.previewMessageId) {
      const edited = await editTelegramMessageText(chatId, draft.previewMessageId, editText, {
        reply_markup: draftEditMarkup()
      });
      if (edited) return;
    }
    await sendTelegramMessage(chatId, editText, { reply_markup: draftEditMarkup() });
    return;
  }

  if (callback.data !== "stock:approve") {
    await answerTelegramCallback(callback.id);
    return;
  }

  const missing = missingApprovalFields(draft);
  if (missing.length) {
    await answerTelegramCallback(callback.id, `Missing: ${missing.join(", ")}`);
    const updatedDraft = await sendOrUpdateDraftPreview(chatId, {
      ...draft,
      stage: nextDraftStage(draft),
      updatedAt: new Date().toISOString()
    });
    await saveDraft(key, updatedDraft);
    return;
  }

  try {
    const created = await createStockAccountFromDraft(draft, 0);
    await saveDraft(key, null);
    if (draft.groupQueueItemId) {
      await deleteGroupQueueItem(draft.groupQueueItemId);
    }
    await answerTelegramCallback(callback.id, "Stock account added.");
    const successMessage = [
      "Stock account added.",
      created.secret_code ? `Code: ${created.secret_code}` : null,
      `Title: ${created.account_title}`,
      "Buying: $0",
      typeof draft.sellingPrice === "number" ? `Selling: $${draft.sellingPrice}` : "Selling: not set"
    ]
      .filter(Boolean)
      .join("\n");

    if (draft.previewMessageId) {
      await editTelegramMessageText(chatId, draft.previewMessageId, successMessage);
    } else {
      await sendTelegramMessage(chatId, successMessage);
    }
    if (draft.groupQueueItemId) {
      await sendNextGroupQueueItem(chatId);
    }
  } catch (error) {
    await answerTelegramCallback(callback.id, "Could not add stock account.");
    await sendTelegramMessage(
      chatId,
      error instanceof Error ? `Could not add stock account: ${error.message}` : "Could not add stock account."
    );
  }
}

export async function GET() {
  await setTelegramCommands();
  return jsonOk({ commands: "registered", service: "telegram-game-category-webhook" });
}

export async function POST(request: Request) {
  const configuredSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  const providedSecret = request.headers.get("x-telegram-bot-api-secret-token");

  if (!configuredSecret || providedSecret !== configuredSecret) {
    return NextResponse.json({ ok: false, message: "Unauthorized webhook request." }, { status: 401 });
  }

  let update: TelegramUpdate;
  try {
    update = (await request.json()) as TelegramUpdate;
  } catch {
    return jsonOk();
  }

  const callback = update.callback_query;
  const callbackChatId = callback?.message?.chat?.id;
  const callbackUserId = callback?.from?.id ? String(callback.from.id) : "";
  const message = update.message ?? update.edited_message;
  const chatId = message?.chat?.id;
  const userId = message?.from?.id ? String(message.from.id) : "";
  const text = message ? messageText(message) : "";
  const isSeparatorMessage = message ? isCheckmarkSeparator(message, text) : false;

  if (callback && callbackChatId) {
    const allowedUserIds = getAllowedUserIds();
    if (!allowedUserIds.size || !allowedUserIds.has(callbackUserId)) {
      await answerTelegramCallback(callback.id, "You are not allowed to use this bot.");
      return jsonOk({ handled: true });
    }

    if (!hasSupabaseEnv() || !hasSupabaseAdminEnv()) {
      await answerTelegramCallback(callback.id, "Supabase environment is missing.");
      return jsonOk({ handled: true });
    }

    try {
      await setTelegramCommands();
      await handleStockCallback(callback, callbackChatId, callbackUserId);
    } catch (error) {
      await answerTelegramCallback(callback.id, "Telegram stock action failed.");
      await sendTelegramMessage(
        callbackChatId,
        error instanceof Error ? `Telegram stock action failed: ${error.message}` : "Telegram stock action failed."
      );
    }
    return jsonOk({ handled: true });
  }

  if (!chatId || (!text && !getImageFileIds(message ?? {}).length && !isSeparatorMessage)) return jsonOk();

  if (!hasSupabaseEnv() || !hasSupabaseAdminEnv()) {
    if (!message || !isGroupChat(message)) {
      await sendTelegramMessage(chatId, "Kings Rock bot is missing Supabase server environment variables.");
    }
    return jsonOk({ handled: true });
  }

  if (update.edited_message && message) {
    try {
      const updatedStock = await updateStockFromEditedTelegramMessage(message, text);
      const updatedQueue = updatedStock ? false : await updateGroupQueueFromEditedTelegramMessage(message, text);
      const updated = updatedStock || updatedQueue;
      return jsonOk({ edited: true, updated });
    } catch (error) {
      if (!message || !isGroupChat(message)) {
        await sendTelegramMessage(
          chatId,
          error instanceof Error ? `Could not update edited stock account: ${error.message}` : "Could not update edited stock account."
        );
      }
      return jsonOk({ edited: true, updated: false });
    }
  }

  if (message && isGroupChat(message)) {
    try {
      await handleGroupStockMessage(message, text);
    } catch (error) {
      await notifyAllowedUsersImportError(error, "Telegram group stock import failed");
      return NextResponse.json({ ok: false, handled: false }, { status: 500 });
    }
    return jsonOk({ handled: true });
  }

  const allowedUserIds = getAllowedUserIds();
  if (!allowedUserIds.size || !allowedUserIds.has(userId)) {
    await sendTelegramMessage(chatId, "You are not allowed to add games to Kings Rock.");
    return jsonOk({ handled: true });
  }

  await setTelegramCommands();

  if (message && isPrivateChat(message)) {
    try {
      const handledRecovery = await handlePrivateRecoveryMessage(message, text);
      if (handledRecovery) {
        return jsonOk({ handled: true });
      }
    } catch (error) {
      await notifyAllowedUsersImportError(error, "Telegram private recovery import failed");
      return NextResponse.json({ ok: false, handled: false }, { status: 500 });
    }
  }

  if (isHelpCommand(text)) {
    await sendTelegramMessage(
      chatId,
      "Kings Rock Telegram commands:\n/addgame - start a stock draft\n/addgame Game Name - add a saved game name\n/addstock - start a stock draft\n/games - show saved games\n/draft - show current stock draft\n/reviewmissing - review accounts found in groups\n/addallmissing - add complete queued accounts\n/cancelstock - delete current draft\n\nPrivate stock import: forward account screenshots/title, then Gmail/password private note. Buying price is saved as $0 automatically. Selling price is optional and can be added later.\n\nPrivate bulk recovery: in this private chat, send ✅, forward one complete stock block (images/title/private note/selling price), then send ✅ again. Repeat per stock. Complete blocks are added without approval; incomplete blocks wait in /reviewmissing. If a queued account is missing only its title, forward its title message here and it will be filled in and added.\n\nGroup scanner: send ✅, then the account images/title/private note/selling price in any order, then ✅ again. Buying price is saved as $0 automatically. Complete blocks are added without approval."
    );
    return jsonOk({ handled: true });
  }

  if (isDraftCommand(text)) {
    const draft = await getDraft(draftKey(chatId, userId));
    if (draft) {
      const updatedDraft = await sendOrUpdateDraftPreview(chatId, draft);
      await saveDraft(draftKey(chatId, userId), updatedDraft);
    } else {
      await sendTelegramMessage(chatId, "No stock draft is active.");
    }
    return jsonOk({ handled: true });
  }

  if (isCancelStockCommand(text)) {
    await saveDraft(draftKey(chatId, userId), null);
    await sendTelegramMessage(chatId, "Stock draft cancelled.");
    return jsonOk({ handled: true });
  }

  if (isGamesCommand(text)) {
    const gameCategories = await listGameCategories();
    await sendTelegramMessage(
      chatId,
      gameCategories.length ? `Current games:\n${gameCategories.join("\n")}` : "No games found yet."
    );
    return jsonOk({ handled: true });
  }

  if (isReviewMissingCommand(text)) {
    await flushOpenGroupBlocks(false);
    await pruneUnusableGroupQueueItems();
    await sendNextGroupQueueItem(chatId);
    return jsonOk({ handled: true });
  }

  if (isApproveAllMissingCommand(text)) {
    await flushOpenGroupBlocks(false);
    const result = await approveCompleteGroupQueueItems(chatId, userId);
    await sendTelegramMessage(
      chatId,
      [
        "Bulk add finished.",
        `Added: ${result.added}`,
        result.removedUnusable ? `Removed unusable fragments: ${result.removedUnusable}` : null,
        result.skippedExisting.length ? `Skipped existing: ${result.skippedExisting.join(", ")}` : null,
        result.remainingComplete ? `Complete accounts still waiting: ${result.remainingComplete}` : null,
        result.incompleteWaiting ? `Incomplete accounts waiting: ${result.incompleteWaiting}` : null,
        result.nextIncompleteMissing.length ? `Next incomplete needs: ${result.nextIncompleteMissing.join(", ")}` : null,
        result.failures.length ? `Errors:\n${result.failures.slice(0, 3).join("\n")}` : null
      ]
        .filter(Boolean)
        .join("\n")
    );
    await sendNextGroupQueueItem(chatId);
    return jsonOk({ handled: true });
  }

  const gameName = normalizeGameName(parseGameCommand(text));
  if (gameName) {
    try {
      const result = await addGameCategory(gameName);
      await sendTelegramMessage(chatId, result.message);
      return jsonOk({ handled: true, gameCategories: result.gameCategories });
    } catch (error) {
      await sendTelegramMessage(
        chatId,
        error instanceof Error ? `Could not add game: ${error.message}` : "Could not add game."
      );
      return jsonOk({ handled: true });
    }
  }

  if (isStartStockImportCommand(text)) {
    await startStockDraft(chatId, userId);
    return jsonOk({ handled: true });
  }

  const handledGroupQueueEdit = await applyGroupQueueEdit(chatId, userId, text);
  if (handledGroupQueueEdit) {
    return jsonOk({ handled: true });
  }

  let handledStockDraft = false;
  try {
    handledStockDraft = await handleStockDraftMessage(chatId, userId, message, text);
  } catch (error) {
    await sendTelegramMessage(
      chatId,
      error instanceof Error ? `Telegram stock import failed: ${error.message}` : "Telegram stock import failed."
    );
    return jsonOk({ handled: true });
  }

  if (!handledStockDraft) {
    await sendTelegramMessage(
      chatId,
      "Use /addgame to start a stock draft, then forward account images/title. Example account title: ML# 1632 collector Natalia EPIC..."
    );
    return jsonOk({ handled: true });
  }

  return jsonOk({ handled: true });
}
