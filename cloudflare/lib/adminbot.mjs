import { combineSabhaDateTime, dayjs, formatSabhaDate, formatSabhaTime, telegramReplyMarkup } from "./helpers.mjs";
import {
  buildAssignmentFollowUpMessage,
  buildAssignmentMessage,
  clearBotSession,
  getAssignmentById,
  getAttachmentsForRole,
  getAttendanceWeek,
  getPeople,
  getPersonById,
  getSabhaWeekById,
  getBotSession,
  getSummaryChat,
  isTelegramAdmin,
  listWeekHeaders,
  markAssignmentSent,
  markFollowUpSent,
  reassignAssignment,
  saveBotSession
} from "./store.mjs";
import {
  answerCallbackQuery,
  sendAssignmentFollowUp,
  sendAssignmentMessage,
  sendBinaryDocument,
  sendDirectMessage,
  sendGroupMessage,
  telegramRequest
} from "./telegram.mjs";

export const ADMIN_COMMANDS = [
  { command: "menu", description: "Admin menu" },
  { command: "attendance", description: "View attendance for a past Sabha" },
  { command: "presenters", description: "Who is doing what, status and materials" },
  { command: "remind", description: "Nudge people who haven't confirmed" },
  { command: "summary", description: "Send the Sabha summary to the group" },
  { command: "message", description: "Message a person or the group" },
  { command: "admin", description: "Open the admin dashboard" },
  { command: "register", description: "Register as a Kishore member" }
];

const COMMAND_NAMES = new Set(["menu", "attendance", "presenters", "remind", "summary", "message", "cancel"]);
const PAGE_SIZE = 8;

function esc(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function tz(env) {
  return env.TIMEZONE || "America/Los_Angeles";
}

function weekLabel(env, week) {
  const when = combineSabhaDateTime(week.sabhaDate, week.sabhaTime, tz(env));
  return `${when.format("ddd MMM D, YYYY")} · ${when.format("h:mm A")}`;
}

function isUpcoming(env, week) {
  return combineSabhaDateTime(week.sabhaDate, week.sabhaTime, tz(env)).isAfter(dayjs());
}

function button(text, data) {
  return { text, callback_data: data };
}

function truncate(text) {
  return text.length > 3900 ? `${text.slice(0, 3890)}\n…` : text;
}

async function show(env, ctx, text, rows = []) {
  const payload = {
    chat_id: String(ctx.chatId),
    text: truncate(text),
    parse_mode: "HTML",
    reply_markup: telegramReplyMarkup(rows)
  };
  if (ctx.messageId) {
    try {
      await telegramRequest(env, "editMessageText", { ...payload, message_id: ctx.messageId });
      return;
    } catch (error) {
      if (/not modified/i.test(error.message)) {
        return;
      }
    }
  }
  await telegramRequest(env, "sendMessage", payload);
}

export async function syncAdminCommands(env, telegramId, isAdmin) {
  try {
    if (isAdmin) {
      await telegramRequest(env, "setMyCommands", {
        commands: ADMIN_COMMANDS,
        scope: { type: "chat", chat_id: Number(telegramId) }
      });
    } else {
      await telegramRequest(env, "deleteMyCommands", { scope: { type: "chat", chat_id: Number(telegramId) } });
    }
  } catch (_error) {
    // The user may not have started the bot yet; commands sync the next time they message it.
  }
}

export async function sendRoleAttachments(env, sabhaWeekId, roleId, chatId) {
  const errors = [];
  let sent = 0;
  for (const attachment of await getAttachmentsForRole(env, sabhaWeekId, roleId)) {
    try {
      const object = await env.BUCKET.get(attachment.r2Key);
      if (!object) {
        throw new Error("file missing");
      }
      await sendBinaryDocument(env, chatId, attachment.fileName, await object.arrayBuffer(), attachment.contentType);
      sent += 1;
    } catch (error) {
      errors.push(`${attachment.fileName}: ${error.message}`);
    }
  }
  return { sent, errors };
}

/* ---------- menus & pickers ---------- */

function menuRows() {
  return [
    [button("📋 Attendance", "a:l:att"), button("🎤 Presenters", "a:l:pre")],
    [button("🔔 Nudge unconfirmed", "a:l:rem"), button("📝 Summary", "a:l:sum")],
    [button("💬 Message", "a:msg")]
  ];
}

async function showMenu(env, ctx) {
  await show(env, ctx, "🙏 <b>Kishore Sabha admin</b>\nWhat would you like to do?", menuRows());
}

async function showWeekPicker(env, ctx, kind) {
  const titles = {
    att: "📋 <b>Attendance</b>\nWhich Sabha?",
    pre: "🎤 <b>Presenters</b>\nWhich Sabha?",
    rem: "🔔 <b>Nudge unconfirmed</b>\nWhich Sabha?",
    sum: "📝 <b>Sabha summary</b>\nWhich Sabha is it for?"
  };
  const weeks = await listWeekHeaders(env, 40);
  const upcoming = weeks.filter((week) => isUpcoming(env, week)).reverse().slice(0, 4);
  const past = weeks.filter((week) => !isUpcoming(env, week)).slice(0, kind === "att" ? 10 : 6);
  const chosen = kind === "att" || kind === "sum" ? [...(kind === "sum" ? upcoming : []), ...past] : [...upcoming, ...past];

  if (!chosen.length) {
    await show(env, ctx, `${titles[kind]}\n\nNo Sabhas found yet.`, [[button("⬅ Menu", "a:menu")]]);
    return;
  }
  const rows = chosen.map((week) => [
    button(`${isUpcoming(env, week) ? "⏳" : "✅"} ${weekLabel(env, week)}`, `a:w:${kind}:${week.id}`)
  ]);
  rows.push([button("⬅ Menu", "a:menu")]);
  await show(env, ctx, titles[kind], rows);
}

async function pickPerson(env, ctx, { title, action, page, onlyLinked, extra = "" }) {
  const people = (await getPeople(env))
    .filter((person) => person.active && (!onlyLinked || person.telegramChatId))
    .sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`));
  const pages = Math.max(1, Math.ceil(people.length / PAGE_SIZE));
  const current = Math.min(Math.max(page, 0), pages - 1);
  const slice = people.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE);
  const rows = slice.map((person) => [
    button(`${person.firstName} ${person.lastName}${person.telegramChatId ? "" : " ⚠️"}`, `${action.pick}${person.id}`)
  ]);
  const nav = [];
  if (current > 0) {
    nav.push(button("◀ Prev", `${action.page}${current - 1}`));
  }
  nav.push(button(`${current + 1}/${pages}`, "a:noop"));
  if (current < pages - 1) {
    nav.push(button("Next ▶", `${action.page}${current + 1}`));
  }
  rows.push(nav);
  rows.push([button("✖ Cancel", "a:cancel")]);
  await show(env, ctx, `${title}${extra}${people.length ? "" : "\n\nNo members found."}`, rows);
}

/* ---------- views ---------- */

function bar(ratio) {
  const filled = Math.round(ratio * 10);
  return "▓".repeat(filled) + "░".repeat(10 - filled);
}

async function showAttendance(env, ctx, weekId) {
  const week = await getAttendanceWeek(env, weekId);
  if (!week) {
    await show(env, ctx, "Sabha not found.", [[button("⬅ Back", "a:l:att")]]);
    return;
  }
  const group = (status) => week.records.filter((record) => (status === null ? !["Present", "Late", "Absent"].includes(record.status) : record.status === status));
  const present = group("Present");
  const late = group("Late");
  const absent = group("Absent");
  const unchecked = group(null);
  const total = week.records.length;
  const attended = present.length + late.length;
  const rate = total ? attended / total : 0;
  const list = (items) => (items.length ? items.map((record) => `• ${esc(record.personName)}`).join("\n") : "<i>none</i>");

  const text = [
    "📋 <b>Attendance</b>",
    `📅 ${esc(formatSabhaDate(week.sabhaDate, tz(env)))} · ${esc(formatSabhaTime(week.sabhaDate, week.sabhaTime, tz(env)))}`,
    "",
    `<b>${attended}/${total} attended (${Math.round(rate * 100)}%)</b>`,
    `<code>${bar(rate)}</code>`,
    "",
    `✅ <b>Present (${present.length})</b>\n${list(present)}`,
    "",
    `🟡 <b>Late (${late.length})</b>\n${list(late)}`,
    "",
    `❌ <b>Absent (${absent.length})</b>\n${list(absent)}`,
    ...(unchecked.length ? ["", `⚪ <b>Not marked (${unchecked.length})</b>\n${list(unchecked)}`] : [])
  ].join("\n");

  await show(env, ctx, text, [[button("🔄 Refresh", `a:w:att:${weekId}`), button("⬅ Back", "a:l:att")]]);
}

function assignmentState(assignment) {
  const isNa = !assignment.personId && (assignment.placeholderName || "").trim().toUpperCase() === "N/A";
  if (isNa) {
    return { icon: "➖", label: "N/A" };
  }
  if (assignment.declinedAt) {
    return { icon: "🟥", label: "Declined" };
  }
  if (assignment.confirmedAt) {
    return { icon: "🟩", label: "Confirmed" };
  }
  return { icon: "⬜", label: assignment.sentAt ? "Awaiting reply" : "Not sent yet" };
}

async function showPresenters(env, ctx, weekId) {
  const week = await getSabhaWeekById(env, weekId);
  if (!week) {
    await show(env, ctx, "Sabha not found.", [[button("⬅ Back", "a:l:pre")]]);
    return;
  }
  const lines = [];
  const rows = [];
  let confirmed = 0;
  let declined = 0;
  for (const assignment of week.assignments) {
    const state = assignmentState(assignment);
    if (state.label === "Confirmed") {
      confirmed += 1;
    }
    if (state.label === "Declined") {
      declined += 1;
    }
    const isNa = state.label === "N/A";
    lines.push(`${state.icon} <b>${esc(assignment.roleName)}</b> — ${isNa ? "<i>N/A (none this week)</i>" : esc(assignment.personName)}${isNa ? "" : ` <i>· ${state.label}</i>`}`);
    if (assignment.declinedAt && assignment.declineReason) {
      lines.push(`      💬 <i>“${esc(assignment.declineReason)}”</i>`);
    }
    const buttons = [];
    const fileCount = (week.attachments || []).filter((file) => file.roleId === assignment.roleId).length;
    if (fileCount) {
      buttons.push(button(`📎 ${assignment.roleName} material (${fileCount})`, `a:mat:${weekId}:${assignment.roleId}`));
    }
    if (assignment.declinedAt) {
      buttons.push(button(`🔁 Reassign ${assignment.roleName}`, `a:ra:${assignment.id}`));
    }
    if (buttons.length) {
      rows.push(buttons);
    }
  }
  const actionable = week.assignments.filter((a) => a.personId).length;
  const text = [
    "🎤 <b>Presenters</b>",
    `📅 ${esc(formatSabhaDate(week.sabhaDate, tz(env)))} · ${esc(formatSabhaTime(week.sabhaDate, week.sabhaTime, tz(env)))}`,
    ...(week.theme ? [`🎯 <i>${esc(week.theme)}</i>`] : []),
    "",
    lines.length ? lines.join("\n") : "<i>No roles assigned yet.</i>",
    "",
    `🟩 ${confirmed} confirmed   ⬜ ${actionable - confirmed - declined} waiting   🟥 ${declined} declined`
  ].join("\n");

  rows.push([button("🔄 Refresh", `a:w:pre:${weekId}`), button("⬅ Back", "a:l:pre")]);
  await show(env, ctx, text, rows);
}

async function showReminder(env, ctx, weekId) {
  const week = await getSabhaWeekById(env, weekId);
  if (!week) {
    await show(env, ctx, "Sabha not found.", [[button("⬅ Back", "a:l:rem")]]);
    return;
  }
  const pending = week.assignments.filter((a) => a.personId && !a.confirmedAt && !a.declinedAt);
  const reachable = pending.filter((a) => a.sentAt && a.telegramChatId);
  const text = [
    "🔔 <b>Nudge unconfirmed</b>",
    `📅 ${esc(formatSabhaDate(week.sabhaDate, tz(env)))}`,
    "",
    pending.length
      ? pending.map((a) => `⬜ <b>${esc(a.roleName)}</b> — ${esc(a.personName)} <i>· ${a.sentAt ? "awaiting reply" : "not sent yet"}</i>`).join("\n")
      : "🎉 Everyone assigned has replied."
  ].join("\n");
  const rows = [];
  if (reachable.length) {
    rows.push([button(`🔔 Nudge ${reachable.length} now`, `a:nudge:${weekId}`)]);
  }
  rows.push([button("⬅ Back", "a:l:rem")]);
  await show(env, ctx, text, rows);
}

/* ---------- actions ---------- */

async function deliverAssignment(env, assignmentId) {
  const assignment = await getAssignmentById(env, assignmentId);
  const week = await getSabhaWeekById(env, assignment.sabhaWeekId);
  if (!assignment.telegramChatId) {
    return { sent: false, reason: `${assignment.personName} hasn't linked Telegram yet, so nothing was sent.` };
  }
  const messageText = await buildAssignmentMessage(env, assignment, week);
  const response = await sendAssignmentMessage(env, { ...assignment, messageText }, week);
  await markAssignmentSent(env, assignment.id, response.message_id);
  const files = await sendRoleAttachments(env, week.id, assignment.roleId, assignment.telegramChatId);
  return { sent: true, fileErrors: files.errors };
}

async function startTextPrompt(env, ctx, state, payload, promptHtml) {
  await saveBotSession(env, ctx.chatId, state, payload);
  await show(env, ctx, `${promptHtml}\n\n<i>Type it below, or tap Cancel.</i>`, [[button("✖ Cancel", "a:cancel")]]);
}

async function askConfirm(env, chatId, payload, previewHtml) {
  await saveBotSession(env, chatId, "admin_confirm", payload);
  await show(env, { chatId }, previewHtml, [[button("✅ Send", "a:send"), button("✖ Cancel", "a:cancel")]]);
}

/* ---------- entry points ---------- */

export async function handleAdminCommand(env, message) {
  const name = (message.text || "").trim().split(/[\s@]/)[0].replace("/", "").toLowerCase();
  if (!COMMAND_NAMES.has(name)) {
    return false;
  }
  const chatId = message.chat.id;
  const userId = message.from?.id ?? chatId;
  if (!(await isTelegramAdmin(env, userId))) {
    if (name === "cancel") {
      return false;
    }
    await sendDirectMessage(env, chatId, "Sorry, that command is for admins only.");
    return true;
  }
  await syncAdminCommands(env, userId, true);
  const ctx = { chatId };
  if (name === "cancel") {
    await clearBotSession(env, chatId);
    await sendDirectMessage(env, chatId, "Cancelled.");
    return true;
  }
  await clearBotSession(env, chatId);
  const kinds = { attendance: "att", presenters: "pre", remind: "rem", summary: "sum" };
  if (name === "menu") {
    await showMenu(env, ctx);
  } else if (name === "message") {
    await showMessageChoice(env, ctx);
  } else {
    await showWeekPicker(env, ctx, kinds[name]);
  }
  return true;
}

async function showMessageChoice(env, ctx) {
  await show(env, ctx, "💬 <b>Send a message</b>\nWho should receive it?", [
    [button("👤 A person", "a:mp:0"), button("👥 The group", "a:mg")],
    [button("⬅ Menu", "a:menu")]
  ]);
}

export async function handleAdminText(env, message, session, deps) {
  if (!session?.state?.startsWith("admin_")) {
    return false;
  }
  const chatId = message.chat.id;
  if (!(await isTelegramAdmin(env, message.from?.id ?? chatId))) {
    return false;
  }
  const text = (message.text || "").trim();
  if (!text) {
    await sendDirectMessage(env, chatId, "Please type the text to send, or /cancel.");
    return true;
  }

  if (session.state === "admin_summary_text") {
    const week = await getSabhaWeekById(env, session.payload.weekId);
    const group = await getSummaryChat(env);
    await askConfirm(env, chatId, { action: "summary", weekId: session.payload.weekId, text },
      `📝 <b>Preview — summary for ${esc(week ? week.sabhaDate : "")}</b>\n${group ? `Will be posted to <b>${esc(group.title || "the group")}</b>` : "⚠️ <b>The group isn't connected yet</b> — add the bot to it and send /setsummarygroup there."}\n\n${esc(text)}`);
    return true;
  }
  if (session.state === "admin_msg_dm_text") {
    const person = await getPersonById(env, session.payload.personId);
    await askConfirm(env, chatId, { action: "dm", personId: session.payload.personId, text },
      `💬 <b>Preview — message to ${esc(person?.firstName)} ${esc(person?.lastName)}</b>\n\n${esc(text)}`);
    return true;
  }
  if (session.state === "admin_msg_group_text") {
    const group = await getSummaryChat(env);
    await askConfirm(env, chatId, { action: "group", text },
      `💬 <b>Preview — message to ${esc(group?.title || "the group")}</b>${group ? "" : "\n⚠️ The group isn't connected yet."}\n\n${esc(text)}`);
    return true;
  }
  return false;
}

export async function handleAdminCallback(env, callbackQuery, deps) {
  const chatId = callbackQuery.message.chat.id;
  const ctx = { chatId, messageId: callbackQuery.message.message_id };
  if (!(await isTelegramAdmin(env, callbackQuery.from.id))) {
    await answerCallbackQuery(env, callbackQuery.id, "Admins only.");
    return;
  }
  const parts = callbackQuery.data.split(":").slice(1);
  const [action, a, b] = parts;
  let toast = "";

  try {
    if (action === "noop") {
      // page indicator
    } else if (action === "menu") {
      await clearBotSession(env, chatId);
      await showMenu(env, ctx);
    } else if (action === "cancel") {
      await clearBotSession(env, chatId);
      await show(env, ctx, "Cancelled.", [[button("⬅ Menu", "a:menu")]]);
    } else if (action === "l") {
      await showWeekPicker(env, ctx, a);
    } else if (action === "w") {
      const weekId = Number(b);
      if (a === "att") {
        await showAttendance(env, ctx, weekId);
      } else if (a === "pre") {
        await showPresenters(env, ctx, weekId);
      } else if (a === "rem") {
        await showReminder(env, ctx, weekId);
      } else if (a === "sum") {
        const week = await getSabhaWeekById(env, weekId);
        await startTextPrompt(env, ctx, "admin_summary_text", { weekId }, `📝 <b>Summary for ${esc(week?.sabhaDate)}</b>\nType the message to post to the group.`);
      }
    } else if (action === "mat") {
      toast = "Sending files…";
      const result = await sendRoleAttachments(env, Number(a), Number(b), chatId);
      if (!result.sent && !result.errors.length) {
        toast = "No files attached.";
      } else if (result.errors.length) {
        await sendDirectMessage(env, chatId, `Some files couldn't be sent: ${result.errors.join("; ")}`);
      }
    } else if (action === "ra" || action === "rl") {
      const assignmentId = Number(a);
      const assignment = await getAssignmentById(env, assignmentId);
      await pickPerson(env, ctx, {
        title: `🔁 <b>Reassign ${esc(assignment?.roleName)}</b>\nPick the new person:`,
        extra: assignment?.declineReason ? `\n<i>Declined by ${esc(assignment.personName)}: “${esc(assignment.declineReason)}”</i>` : "",
        action: { pick: `a:rp:${assignmentId}:`, page: `a:rl:${assignmentId}:` },
        page: action === "rl" ? Number(b) : 0,
        onlyLinked: false
      });
    } else if (action === "rp") {
      const assignmentId = Number(a);
      const person = await getPersonById(env, Number(b));
      const updated = await reassignAssignment(env, assignmentId, Number(b));
      const result = await deliverAssignment(env, assignmentId);
      toast = result.sent ? "Reassigned and sent." : "Reassigned.";
      await sendDirectMessage(
        env,
        chatId,
        `🔁 ${updated.roleName} is now assigned to ${person.firstName} ${person.lastName}. ${result.sent ? "They've been sent the assignment." : result.reason}`
      );
      await showPresenters(env, ctx, updated.sabhaWeekId);
    } else if (action === "nudge") {
      const week = await getSabhaWeekById(env, Number(a));
      let count = 0;
      for (const assignment of week.assignments) {
        if (assignment.personId && assignment.sentAt && assignment.telegramChatId && !assignment.confirmedAt && !assignment.declinedAt) {
          await sendAssignmentFollowUp(env, assignment, await buildAssignmentFollowUpMessage(env, assignment, week));
          await markFollowUpSent(env, assignment.id);
          count += 1;
        }
      }
      toast = `Nudged ${count} ${count === 1 ? "person" : "people"}.`;
      await showReminder(env, ctx, week.id);
    } else if (action === "msg") {
      await showMessageChoice(env, ctx);
    } else if (action === "mp") {
      await pickPerson(env, ctx, {
        title: "👤 <b>Message a person</b>\nPick who:",
        action: { pick: "a:mq:", page: "a:mp:" },
        page: Number(a),
        onlyLinked: true
      });
    } else if (action === "mq") {
      const person = await getPersonById(env, Number(a));
      await startTextPrompt(env, ctx, "admin_msg_dm_text", { personId: person.id }, `💬 <b>Message to ${esc(person.firstName)} ${esc(person.lastName)}</b>`);
    } else if (action === "mg") {
      await startTextPrompt(env, ctx, "admin_msg_group_text", {}, "👥 <b>Message to the group</b>");
    } else if (action === "send") {
      const session = await getBotSession(env, chatId);
      if (session?.state !== "admin_confirm") {
        toast = "Nothing to send.";
      } else {
        const { action: what, text, weekId, personId } = session.payload;
        if (what === "summary") {
          await deps.sendSabhaSummary(env, weekId, { messageText: text });
          await show(env, ctx, "✅ Summary sent to the group.", [[button("⬅ Menu", "a:menu")]]);
        } else if (what === "dm") {
          const person = await getPersonById(env, personId);
          await sendDirectMessage(env, person.telegramChatId, text);
          await show(env, ctx, `✅ Sent to ${esc(person.firstName)} ${esc(person.lastName)}.`, [[button("⬅ Menu", "a:menu")]]);
        } else if (what === "group") {
          const group = await getSummaryChat(env);
          if (!group?.chatId) {
            throw new Error("The group hasn't been connected yet.");
          }
          await sendGroupMessage(env, group.chatId, text);
          await show(env, ctx, "✅ Sent to the group.", [[button("⬅ Menu", "a:menu")]]);
        }
        await clearBotSession(env, chatId);
        toast = "Sent.";
      }
    }
  } catch (error) {
    toast = "Something went wrong.";
    await sendDirectMessage(env, chatId, `⚠️ ${error.message}`);
  }

  await answerCallbackQuery(env, callbackQuery.id, toast);
}
