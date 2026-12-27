import { Bot, InputFile } from "grammy";
import { Redis } from "@upstash/redis";

export const bot = new Bot(process.env.BOT_TOKEN, { client: { timeoutSeconds: 10 } });

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
});

const USERS = "spidey_approval_users";
const BC = "spidey_approval_broadcasts";
// Keep the previous custom template as an untouched backup.
const WELCOME = "spidey_approval_welcome_v2";
const editKey = id => `spidey_approval_welcome_edit_v1:${id}`;
const STARTS = "spidey_approval_started_v1";
const JOBS = "spidey_approval_jobs_v1";
const DEFAULT_WELCOME =
  "👋 Welcome, {name}!\n\nYour request to join **{channel}** has been approved. ✅\n\nThank you for joining us. We are glad to have you here!";

const ADMINS = new Set(
  (process.env.ADMIN_IDS || "").split(",").map((s) => Number(s.trim())).filter(Boolean)
);

const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (s) =>
  esc(s)
    .replace(/\*\*\*(.+?)\*\*\*/gs, "<b><i>$1</i></b>")
    .replace(/\*\*(.+?)\*\*/gs, "<b>$1</b>")
    .replace(/__(.+?)__/gs, "<i>$1</i>");

const safe = async (fn, fallback = null) => {
  try {
    return await fn();
  } catch (e) {
    console.error("redis error:", e?.message);
    return fallback;
  }
};

const getUser = (id) => redis.hget(USERS, String(id));
const setUser = (id, data) => redis.hset(USERS, { [id]: data });
// A join request is not evidence of a private bot chat or announcement consent.
const eligible = (legacy, started) => !legacy?.banned && Boolean(started?.startedAt) && started?.subscribed === true;
const allUsers = async () => {
  const [legacy, started] = await Promise.all([redis.hgetall(USERS), redis.hgetall(STARTS)]);
  const ids = new Set([...Object.keys(legacy || {}), ...Object.keys(started || {})]);
  return [...ids].map(id => ({ ...started?.[id], ...legacy?.[id], id: Number(id),
    started: Boolean(started?.[id]), subscribed: eligible(legacy?.[id], started?.[id]) }));
};
const line = (u) =>
  `${u.id} | ${u.name} | @${u.username} | ${u.chatTitle} | ${u.banned ? "BANNED" : "active"}`;

bot.catch((err) => {
  console.error("bot error:", err?.error?.message || err?.message);
});

bot.on("chat_join_request", async (ctx) => {
  const { from: user, chat, user_chat_id } = ctx.chatJoinRequest;
  const old = await safe(() => getUser(user.id));

  if (old?.banned) {
    await ctx.api.declineChatJoinRequest(chat.id, user.id);
    return;
  }

  await ctx.api.approveChatJoinRequest(chat.id, user.id);

  await safe(() =>
    setUser(user.id, {
      ...old,
      name: user.first_name || "",
      username: user.username || "",
      chatId: chat.id,
      chatTitle: chat.title || "",
      banned: old?.banned || false,
      joinedAt: old?.joinedAt || new Date().toISOString(),
    })
  );

  const tpl = (await safe(() => redis.get(WELCOME))) || DEFAULT_WELCOME;
  const html = fmt(tpl)
    .replaceAll("{name}", esc(user.first_name || "there"))
    .replaceAll("{channel}", esc(chat.title || "Channel"));
  try {
    await ctx.api.sendMessage(user_chat_id, html, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
    });
  } catch {}
});

const rememberStart = async (ctx, subscribed) => {
  const id = ctx.from.id;
  const previous = await redis.hget(STARTS, String(id));
  await redis.hset(STARTS, { [id]: {
    ...previous, name: ctx.from.first_name || "", username: ctx.from.username || "",
    startedAt: previous?.startedAt || new Date().toISOString(),
    subscribed: subscribed ?? previous?.subscribed ?? false
  }});
};
const privateBot = bot.filter(ctx => ctx.chat?.type === "private" && Boolean(ctx.from));
privateBot.command("start", async ctx => {
  if (ADMINS.has(ctx.from.id)) return ctx.reply("Approval bot admin menu", { reply_markup: { inline_keyboard: [[{ text: "⚙️ Welcome Settings", callback_data: "welcome:menu" }]] } });
  const previous = await redis.hget(STARTS, String(ctx.from.id));
  await rememberStart(ctx, previous?.subscribed === true);
  await ctx.reply("Welcome! ✅\n\nI manage channel join requests. To receive channel announcements, tap Subscribe or use /subscribe. You can opt out anytime with /stop.", {reply_markup:{inline_keyboard:[[{text:"Subscribe to updates",callback_data:"updates:subscribe"}]]}});
});
privateBot.command("subscribe", async ctx => {
  await rememberStart(ctx, true);
  await ctx.reply("You are subscribed to channel announcements. Use /stop to opt out anytime.");
});
privateBot.callbackQuery("updates:subscribe", async ctx => {
  await ctx.answerCallbackQuery();
  await rememberStart(ctx, true);
  await ctx.reply("✅ Subscribed to channel announcements. Use /stop to opt out anytime.");
});
privateBot.command("stop", async ctx => {
  await rememberStart(ctx, false);
  await ctx.reply("You will no longer receive announcements. Use /subscribe to opt in again.");
});

const admin = bot.filter((ctx) => ADMINS.has(ctx.from?.id) && ctx.chat?.type === "private");

admin.command("ban", async (ctx) => {
  const id = parseInt(ctx.match);
  if (!id) return ctx.reply("Usage: /ban <user_id>");
  const u = (await safe(() => getUser(id))) || {};
  await setUser(id, { ...u, banned: true });
  if (u.chatId) {
    try { await ctx.api.banChatMember(u.chatId, id); } catch {}
  }
  await ctx.reply(`🚫 ${id} banned`);
});

admin.command("unban", async (ctx) => {
  const id = parseInt(ctx.match);
  if (!id) return ctx.reply("Usage: /unban <user_id>");
  const u = (await safe(() => getUser(id))) || {};
  await setUser(id, { ...u, banned: false });
  if (u.chatId) {
    try { await ctx.api.unbanChatMember(u.chatId, id, { only_if_banned: true }); } catch {}
  }
  await ctx.reply(`✅ ${id} unbanned`);
});

admin.command(["users", "userlist"], async (ctx) => {
  const list = await allUsers();
  const banned = list.filter((u) => u.banned).length;
  const txt = list.map(line).join("\n") || "No users";
  await ctx.replyWithDocument(new InputFile(Buffer.from(txt), "users.txt"), {
    caption: `Stored records: ${list.length}\nBanned: ${banned}\nStarted (recorded): ${list.filter(u => u.started).length}\nBroadcast subscribers: ${list.filter(u => u.subscribed).length}\nNot eligible: ${list.filter(u => !u.subscribed).length}`,
  });
});

admin.command("bans", async (ctx) => {
  const list = (await allUsers()).filter((u) => u.banned);
  if (!list.length) return ctx.reply("No banned users");
  if (list.length <= 40) return ctx.reply(list.map(line).join("\n"));
  await ctx.replyWithDocument(new InputFile(Buffer.from(list.map(line).join("\n")), "banned.txt"), {
    caption: `Banned: ${list.length}`,
  });
});

// Persist each new broadcast separately. Older broadcast and user keys are untouched.
admin.command("stats", async ctx => {
  const list = await allUsers();
  return ctx.reply(`Stored records: ${list.length}\nRecorded private starts: ${list.filter(u => u.started).length}\nBroadcast subscribers: ${list.filter(u => u.subscribed).length}\nJoin-only/unconfirmed or opted out: ${list.filter(u => !u.subscribed).length}\nBanned: ${list.filter(u => u.banned).length}`);
});
const reportJob = (j) => {
  const left = j.pending.length;
  return `📢 Broadcast ${j.id}\n✅ Sent: ${j.sent.length}\n❌ Failed: ${j.failed} (unreachable: ${j.unreachable || 0})\n⏭ Skipped: ${j.skipped}\n❔ Unconfirmed: ${j.uncertain}\n⏳ Pending: ${left}` +
    (left ? `\nContinue: /continue ${j.id}` : "\nComplete") +
    (j.sent.length ? `\nUndo sent messages: /delete ${j.id}` : "");
};
const processBroadcast = async (ctx, bid, newJob) => {
  const lock = "spidey_approval_broadcast_lock_v1";
  const token = String(ctx.update.update_id);
  if (!await redis.set(lock, token, { nx: true, ex: 70 })) {
    return ctx.reply("Another broadcast is processing. Please try again shortly.");
  }
  let job;
  try {
    job = await redis.hget(JOBS, bid);
    if (!job && newJob) {
      job = newJob;
      await redis.hset(JOBS, { [bid]: job });
    }
    if (!job || job.owner !== ctx.from.id) return ctx.reply("Broadcast not found.");
    // Old jobs were constructed with the incorrect join-only audience. Preserve their records and undo IDs, but never resume delivery.
    if (job.audienceVersion !== 2) return ctx.reply(`This older broadcast is closed for delivery. Its ${job.sent.length} sent messages and records are preserved. Start a new /broadcast for subscribed users only.`);
    if (job.inflight?.length) {
      // A process stopped after reserving these deliveries. Never duplicate an ambiguous send.
      job.uncertain += job.inflight.length;
      job.inflight = [];
      await redis.hset(JOBS, { [bid]: job });
    }
    const deadline = Date.now() + 38000;
    if ((job.retryAfter || 0) <= Date.now()) {
      while (job.pending.length && Date.now() < deadline) {
        const batch = job.pending.splice(0, 15);
        job.inflight = batch;
        await redis.hset(JOBS, { [bid]: job });
        const results = await Promise.all(batch.map(async entry => {
          const { id, attempts } = entry;
          try {
            const [u, opt] = await Promise.all([getUser(id), redis.hget(STARTS, String(id))]);
            if (!eligible(u, opt)) return { kind: "skip" };
          } catch { return { kind: "defer", entry, retry: 2 }; }
          try {
            const result = job.source
              ? await ctx.api.copyMessage(id, job.source.chatId, job.source.messageId)
              : await ctx.api.sendMessage(id, job.text);
            return { kind: "sent", pair: [id, result.message_id] };
          } catch (e) {
            if (e.error_code === 429 && attempts < 3)
              return { kind: "defer", entry: { id, attempts: attempts + 1 }, retry: Math.max(1, e.parameters?.retry_after || 1) };
            if (!e.error_code || e.error_code >= 500) return { kind: "uncertain" };
            if (e.error_code === 403) return { kind: "unreachable" };
            return { kind: "failed" };
          }
        }));
        let retry = 0;
        for (const r of results) {
          if (r.kind === "sent") job.sent.push(r.pair);
          else if (r.kind === "skip") job.skipped++;
          else if (r.kind === "uncertain") job.uncertain++;
          else if (r.kind === "failed") job.failed++;
          else if (r.kind === "unreachable") {job.failed++; job.unreachable = (job.unreachable || 0) + 1;}
          else { job.pending.push(r.entry); retry = Math.max(retry, r.retry); }
        }
        job.inflight = [];
        if (retry) job.retryAfter = Date.now() + retry * 1000;
        // Atomic checkpoint, including the legacy undo record.
        const tx = redis.multi();
        tx.hset(JOBS, { [bid]: job });
        if (job.sent.length) tx.hset(BC, { [bid]: job.sent });
        await tx.exec();
        if (retry) break;
        await sleep(750);
      }
    }
    return ctx.reply(reportJob(job) + ((job.retryAfter || 0) > Date.now() ? "\nTelegram or storage is temporarily rate-limited. Wait before continuing." : ""), job.pending.length ? {reply_markup:{inline_keyboard:[[{text:"▶️ Continue broadcast",callback_data:`bc_resume:${bid}`}]]}} : {});
  } finally {
    // The lock cannot expire before the function's 60s maximum duration.
    await redis.del(lock);
  }
};
admin.command("broadcast", async ctx => {
  const reply = ctx.msg.reply_to_message;
  const text = ctx.match;
  if (!reply && !text) return ctx.reply("Usage: /broadcast <text> or reply to a message with /broadcast");
  const ids = (await allUsers()).filter(u => !u.banned && u.subscribed).map(u => u.id);
  if (!ids.length) return ctx.reply("No eligible recipients. Existing users are preserved. Users can /start and /subscribe to announcements.");
  const id = `v1-${ctx.update.update_id}`;
  const job = { id, owner: ctx.from.id, audienceVersion: 2, pending: ids.map(id => ({ id, attempts: 0 })),
    inflight: [], sent: [], failed: 0, skipped: 0, uncertain: 0,
    source: reply ? { chatId: ctx.chat.id, messageId: reply.message_id } : null, text: reply ? null : text };
  await processBroadcast(ctx, id, job);
});
admin.command("continue", async ctx => {
  const id = ctx.match.trim();
  if (!/^v1-\d+$/.test(id)) return ctx.reply("Usage: /continue <broadcast_id>");
  await processBroadcast(ctx, id);
});

admin.callbackQuery(/^bc_resume:(v1-\d+)$/, async ctx => { await ctx.answerCallbackQuery(); await processBroadcast(ctx, ctx.match[1]); });

admin.command("delete", async (ctx) => {
  const bid = ctx.match.trim();
  if (!bid) return ctx.reply("Usage: /delete <broadcast_id>");
  const job = await redis.hget(JOBS, bid);
  if (job && job.audienceVersion === 2 && (job.pending.length || job.inflight.length)) return ctx.reply("Complete the pending broadcast before undoing it.");
  const items = await safe(() => redis.hget(BC, bid));
  if (!items || !items.length) return ctx.reply("Broadcast ID not found");

  let ok = 0, fail = 0, i = 0;
  const start = Date.now();

  for (; i < items.length && Date.now() - start < 45000; i += 20) {
    await Promise.all(
      items.slice(i, i + 20).map(async ([chatId, msgId]) => {
        try {
          await ctx.api.deleteMessage(chatId, msgId);
          ok++;
        } catch {
          fail++;
        }
      })
    );
    await sleep(800);
  }

  const rest = items.slice(i);
  if (rest.length) await safe(() => redis.hset(BC, { [bid]: rest }));
  else await safe(() => redis.hdel(BC, bid));

  await ctx.reply(`🗑 Deleted: ${ok}\n❌ Failed: ${fail}` + (rest.length ? `\n⏱ Remaining: ${rest.length}, run /delete ${bid} again` : ""));
});

admin.command("post", async (ctx) => {
  const r = ctx.msg.reply_to_message;
  if (!r) return ctx.reply("Reply to a message with /post");
  const chats = [...new Set((await allUsers()).map((u) => u.chatId).filter(Boolean))];
  for (const c of chats) {
    try { await ctx.api.copyMessage(c, ctx.chat.id, r.message_id); } catch {}
  }
  await ctx.reply(`📣 Posted to ${chats.length} channel(s)`);
});

admin.command("setwelcome", async (ctx) => {
  const t = ctx.match.trim();
  if (!t) {
    const cur = (await safe(() => redis.get(WELCOME))) || DEFAULT_WELCOME;
    return ctx.reply(`Current welcome:\n\n${cur}\n\nChange: /setwelcome <text>\nReset: /setwelcome reset`);
  }
  if (t === "reset") {
    await redis.del(WELCOME);
    return ctx.reply("Reset ✅");
  }
  await redis.set(WELCOME, t);
  await ctx.reply("Welcome message saved ✅");
});

const welcomeMenu = async ctx => {
  await redis.del(editKey(ctx.from.id));
  return ctx.reply("⚙️ Welcome Settings\n\nCustomize the text sent after a channel join request is approved.", {
    reply_markup: { inline_keyboard: [
      [{ text: "👁 Preview", callback_data: "welcome:preview" }, { text: "✏️ Edit Message", callback_data: "welcome:edit" }],
      [{ text: "↩️ Reset to Default", callback_data: "welcome:reset" }]
    ] }
  });
};
admin.command("welcome", welcomeMenu);
admin.callbackQuery(/^welcome:(menu|preview|edit|reset|confirm|cancel)$/, async ctx => {
  await ctx.answerCallbackQuery();
  const action = ctx.match[1];
  if (action === "menu" || action === "cancel") return welcomeMenu(ctx);
  if (action === "preview") {
    const tpl = (await redis.get(WELCOME)) || DEFAULT_WELCOME;
    const html = fmt(tpl).replaceAll("{name}", esc(ctx.from.first_name || "Member"))
      .replaceAll("{channel}", "Example Channel");
    return ctx.reply(html, { parse_mode: "HTML", link_preview_options:{is_disabled:true},
      reply_markup:{inline_keyboard:[[{text:"⬅️ Welcome Settings",callback_data:"welcome:menu"}]]} });
  }
  if (action === "edit") {
    await redis.set(editKey(ctx.from.id), "1", {ex: 300});
    return ctx.reply("Send your new welcome text. Use {name} for the member and {channel} for the channel name. **Bold** is supported.\n\nYou have 5 minutes to send it.", {
      reply_markup:{inline_keyboard:[[{text:"Cancel",callback_data:"welcome:cancel"}]]}
    });
  }
  if (action === "reset") return ctx.reply("Restore the default English welcome message?", {
    reply_markup:{inline_keyboard:[[{text:"Reset",callback_data:"welcome:confirm"},{text:"Cancel",callback_data:"welcome:cancel"}]]}
  });
  await redis.del(WELCOME);
  await welcomeMenu(ctx);
});
admin.on("message:text", async (ctx, next) => {
  const text = ctx.message.text.trim();
  if (text.startsWith("/") || !await redis.get(editKey(ctx.from.id))) return next();
  if (!text || text.length > 3500) return ctx.reply("Please send a welcome message between 1 and 3500 characters.");
  await redis.set(WELCOME, text);
  await redis.del(editKey(ctx.from.id));
  await ctx.reply("✅ Welcome message saved.", {reply_markup:{inline_keyboard:[[{text:"👁 Preview",callback_data:"welcome:preview"}],[{text:"⚙️ Settings",callback_data:"welcome:menu"}]]}});
});


