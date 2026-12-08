import { handleAdminCallback, handleAdminCommand, handleAdminText, sendRoleAttachments, syncAdminCommands } from "./lib/adminbot.mjs";
import { buildScheduleXlsx } from "./lib/xlsx.mjs";
import { createAuthToken, requireAuth, verifyTelegramInitData } from "./lib/auth.mjs";
import {
  addCorsHeaders,
  ALLOWED_CENTERS,
  corsPreflight,
  dayjs,
  jsonResponse,
  telegramKeyboard,
  telegramRemoveKeyboard,
  telegramReplyMarkup
} from "./lib/helpers.mjs";
import {
  buildAttendanceCsv,
  addAdmin,
  buildScheduleData,
  createAttachment,
  deleteAttachment,
  getAttachmentById,
  getAttachmentsForRole,
  getAdminRole,
  getOwnerIds,
  isTelegramAdmin,
  listAdmins,
  removeAdmin,
  getAttendanceOverview,
  getAttendanceSessionByToken,
  getAttendanceWeek,
  buildDefaultSummaryMessage,
  buildAssignmentFollowUpMessage,
  clearBotSession,
  confirmAssignment,
  consumeLinkToken,
  createPerson,
  createSabhaWeek,
  deletePerson,
  deleteSabhaWeek,
  declineAssignment,
  ensureAttendanceSession,
  finalizeAttendanceForDueSessions,
  findUpcomingSabha,
  generateLinkToken,
  getAssignmentById,
  getBotSession,
  getCoordinator,
  getHistory,
  getNotificationAssignments,
  getOverview,
  getPendingFollowUpAssignments,
  getPeople,
  getPersonById,
  getPersonByTelegramChatId,
  getReminderSnapshot,
  getRoles,
  getSabhaSummaryByWeekId,
  getSabhaSummarySendHistory,
  getSabhaWeekById,
  getSummaryChat,
  getSetting,
  getTemplates,
  logConfirmationEvent,
  markAttendanceFromTelegram,
  markAttendanceReportSent,
  markAssignmentSent,
  markFollowUpSent,
  markSabhaSummarySent,
  saveBotSession,
  setSummaryChatTarget,
  setSetting,
  tryRecordProcessedUpdate,
  upsertAttendanceManual,
  updatePerson,
  updateAttendanceSession,
  updateSabhaWeek,
  updateTemplate,
  upsertAssignments,
  upsertSabhaSummary,
  upsertPersonFromTelegram,
  upsertTelegramChat
} from "./lib/store.mjs";
import {
  answerCallbackQuery,
  sendAssignmentFollowUp,
  sendAssignmentMessage,
  sendDirectMessage,
  sendGroupMessage,
  sendBinaryDocument,
  sendTextDocument,
  telegramRequest
} from "./lib/telegram.mjs";

async function readJson(request) {
  try {
    return await request.json();
  } catch (_error) {
    return {};
  }
}

function unauthorized() {
  return jsonResponse({ error: "Unauthorized" }, { status: 401 });
}

function notFound() {
  return jsonResponse({ error: "Not found" }, { status: 404 });
}

function errorResponse(error, status = 400) {
  return jsonResponse({ error: error.message || "Request failed" }, { status });
}

async function notifyCoordinator(env, text) {
  const coordinator = await getCoordinator(env);
  if (!coordinator?.telegramChatId) {
    return false;
  }

  await sendDirectMessage(env, coordinator.telegramChatId, text);
  return true;
}

async function sendAttendanceReport(env, attendanceSessionId, sabhaWeekId) {
  const coordinator = await getCoordinator(env);
  if (!coordinator?.telegramChatId) {
    throw new Error("No Telegram-linked Kishore coordinator is set.");
  }

  const attendanceWeek = await getAttendanceWeek(env, sabhaWeekId);
  const csv = await buildAttendanceCsv(env, sabhaWeekId);
  const fileName = `attendance-${attendanceWeek.sabhaDate}.csv`;
  const response = await sendTextDocument(
    env,
    coordinator.telegramChatId,
    fileName,
    csv,
    `Jay Swaminarayan. Here is the attendance report for ${attendanceWeek.sabhaDate} at ${attendanceWeek.sabhaTime}.`
  );
  await markAttendanceReportSent(env, attendanceSessionId, response.message_id);
  return response;
}

async function sendSabhaSummary(env, sabhaWeekId, payload = {}) {
  const summaryChat = await getSummaryChat(env);
  if (!summaryChat?.chatId) {
    throw new Error("The SF Kishore Mandal group has not been connected yet.");
  }

  const summary = await upsertSabhaSummary(env, sabhaWeekId, payload);
  const response = await sendGroupMessage(env, summaryChat.chatId, summary.messageText);
  await markSabhaSummarySent(env, sabhaWeekId, response.message_id);

  return {
    response,
    summaryChat,
    summary: {
      ...(await getSabhaSummaryByWeekId(env, sabhaWeekId)),
      sendHistory: await getSabhaSummarySendHistory(env, sabhaWeekId)
    }
  };
}

async function sendAssignments(env, sabhaWeekId) {
  const { sabhaWeek, assignments } = await getNotificationAssignments(env, sabhaWeekId);
  const results = [];

  for (const assignment of assignments) {
    try {
      if (!assignment.telegramChatId) {
        throw new Error(`${assignment.personName} does not have a linked Telegram account yet.`);
      }
      const response = await sendAssignmentMessage(env, assignment, sabhaWeek);
      await markAssignmentSent(env, assignment.id, response.message_id);
      const attachmentErrors = (await sendRoleAttachments(env, sabhaWeekId, assignment.roleId, assignment.telegramChatId)).errors;
      results.push({ assignmentId: assignment.id, ok: true, ...(attachmentErrors.length ? { attachmentErrors } : {}) });
    } catch (error) {
      results.push({ assignmentId: assignment.id, ok: false, error: error.message });
    }
  }

  return { sabhaWeekId, results };
}

async function processStartCommand(env, message) {
  const token = (message.text || "").split(" ")[1];
  if (token?.startsWith("attend_")) {
    const attendanceToken = token.slice("attend_".length);
    const existing = await getPersonByTelegramChatId(env, message.chat.id);

    if (existing) {
      const result = await markAttendanceFromTelegram(env, attendanceToken, message.chat.id);
      if (!result.ok && result.reason === "closed") {
        await sendDirectMessage(env, message.chat.id, "This attendance check-in is closed for that Sabha.");
        return;
      }
      if (result.lockedManual) {
        await sendDirectMessage(env, message.chat.id, "Your attendance was already updated manually by the coordinator.");
        return;
      }
      if (result.alreadyRecorded) {
        await sendDirectMessage(env, message.chat.id, `Your attendance is already marked as ${result.status}.`);
        return;
      }
      await sendDirectMessage(
        env,
        message.chat.id,
        `Attendance recorded. You are marked ${result.status} for Kishore Sabha on ${result.sabhaWeek.sabhaDate}.`
      );
      return;
    }

    const attendanceSession = await getAttendanceSessionByToken(env, attendanceToken);
    if (!attendanceSession || !attendanceSession.active || dayjs(attendanceSession.expiresAt).isSame(dayjs()) || dayjs(attendanceSession.expiresAt).isBefore(dayjs())) {
      await sendDirectMessage(env, message.chat.id, "This attendance check-in is closed for that Sabha.");
      return;
    }

    await clearBotSession(env, message.chat.id);
    await saveBotSession(env, message.chat.id, "register_first_name", {
      pendingAttendanceToken: attendanceToken
    });
    await sendDirectMessage(env, message.chat.id, "Jay Swaminarayan. Let's get you connected first. What is your first name?");
    return;
  }

  if (!token) {
    const session = await getBotSession(env, message.chat.id);
    const existing = await getPersonByTelegramChatId(env, message.chat.id);
    if (existing && !session) {
      await sendDirectMessage(
        env,
        message.chat.id,
        `Jay Swaminarayan ${existing.firstName}. You are already connected and will receive future Kishore Sabha messages here.`
      );
      return;
    }

    await clearBotSession(env, message.chat.id);
    await saveBotSession(env, message.chat.id, "register_first_name", {});
    await sendDirectMessage(env, message.chat.id, "Jay Swaminarayan. Let's get you connected. What is your first name?");
    return;
  }

  const person = await consumeLinkToken(env, token, message.chat.id, message.from?.username);
  if (!person) {
    await sendDirectMessage(env, message.chat.id, "That connect code is not valid anymore. Please generate a new one from the dashboard.");
    return;
  }

  await sendDirectMessage(
    env,
    message.chat.id,
    `You are now linked as ${person.firstName} ${person.lastName}. Future Kishore Sabha assignments will come here.`
  );
}

async function processRegistrationMessage(env, message, session) {
  const answer = (message.text || "").trim();
  if (!answer) {
    await sendDirectMessage(env, message.chat.id, "Please send a text reply so I can continue.");
    return true;
  }

  if (!session) {
    const existing = await getPersonByTelegramChatId(env, message.chat.id);
    if (existing) {
      return false;
    }
    await saveBotSession(env, message.chat.id, "register_first_name", {});
    await sendDirectMessage(env, message.chat.id, "Jay Swaminarayan. What is your first name?");
    return true;
  }

  if (session.state === "register_first_name") {
    await saveBotSession(env, message.chat.id, "register_last_name", { ...session.payload, firstName: answer });
    await sendDirectMessage(env, message.chat.id, "What is your last name?");
    return true;
  }

  if (session.state === "register_last_name") {
    await saveBotSession(env, message.chat.id, "register_bkms_id", { ...session.payload, lastName: answer });
    await sendDirectMessage(env, message.chat.id, "What is your BKMS/MIS ID?");
    return true;
  }

  if (session.state === "register_bkms_id") {
    await saveBotSession(env, message.chat.id, "register_center", { ...session.payload, bkmsId: answer });
    await sendDirectMessage(
      env,
      message.chat.id,
      "Which center are you from? Tap one of the options below.",
      {
        reply_markup: telegramKeyboard([ALLOWED_CENTERS.map((center) => ({ text: center }))])
      }
    );
    return true;
  }

  if (session.state === "register_center") {
    if (!ALLOWED_CENTERS.includes(answer)) {
      await sendDirectMessage(
        env,
        message.chat.id,
        "Please tap one of the center buttons below.",
        {
          reply_markup: telegramKeyboard([ALLOWED_CENTERS.map((center) => ({ text: center }))])
        }
      );
      return true;
    }

    const person = await upsertPersonFromTelegram(env, {
      ...session.payload,
      center: answer,
      telegramChatId: message.chat.id,
      telegramUsername: message.from?.username || null
    });
    await clearBotSession(env, message.chat.id);
    await sendDirectMessage(
      env,
      message.chat.id,
      `Thanks ${person.firstName}. You are now registered and will receive Kishore Sabha assignments here.`,
      {
        reply_markup: telegramRemoveKeyboard()
      }
    );

    if (session.payload?.pendingAttendanceToken) {
      const attendanceResult = await markAttendanceFromTelegram(env, session.payload.pendingAttendanceToken, message.chat.id);
      if (attendanceResult.ok && attendanceResult.status) {
        await sendDirectMessage(
          env,
          message.chat.id,
          `Attendance recorded. You are marked ${attendanceResult.status} for Kishore Sabha on ${attendanceResult.sabhaWeek.sabhaDate}.`
        );
      } else {
        await sendDirectMessage(env, message.chat.id, "You are registered, but that attendance check-in is now closed.");
      }
    }
    return true;
  }

  if (session.state === "decline_reason") {
    const assignmentId = Number(session.payload.assignmentId);
    const { assignment, alreadyDeclined } = await declineAssignment(env, assignmentId, answer);
    await clearBotSession(env, message.chat.id);

    if (!assignment) {
      await sendDirectMessage(env, message.chat.id, "I could not find that assignment anymore.");
      return true;
    }

    if (alreadyDeclined) {
      await sendDirectMessage(env, message.chat.id, "This assignment was already marked as declined.");
      return true;
    }

    await logConfirmationEvent(env, assignment.id, "declined", answer);
    await sendDirectMessage(env, message.chat.id, "Thanks. I marked this assignment as declined and shared your reason with the coordinator.");
    await notifyCoordinator(env, `${assignment.personName} declined ${assignment.roleName}. Reason: ${answer}`);
    return true;
  }

  return false;
}

async function processCallbackQuery(env, callbackQuery) {
  const data = callbackQuery.data || "";
  if (data.startsWith("a:")) {
    await handleAdminCallback(env, callbackQuery, { sendSabhaSummary });
    return;
  }
  const assignmentId = Number(data.split(":")[1]);
  const assignment = await getAssignmentById(env, assignmentId);
  if (!assignment) {
    await answerCallbackQuery(env, callbackQuery.id, "Assignment not found.");
    return;
  }

  if (data.startsWith("confirm:")) {
    const { assignment: updatedAssignment, alreadyConfirmed } = await confirmAssignment(env, assignmentId);
    if (alreadyConfirmed) {
      await answerCallbackQuery(env, callbackQuery.id, "Already confirmed.");
      return;
    }

    await logConfirmationEvent(env, assignmentId, "confirmed", "Confirmed via Telegram");
    await answerCallbackQuery(env, callbackQuery.id, "Confirmed. Thank you.");
    await notifyCoordinator(env, `${updatedAssignment.personName} confirmed ${updatedAssignment.roleName}.`);
    return;
  }

  if (data.startsWith("decline:")) {
    await saveBotSession(env, callbackQuery.message.chat.id, "decline_reason", { assignmentId });
    await answerCallbackQuery(env, callbackQuery.id, "Please send a short reason.");
    await sendDirectMessage(
      env,
      callbackQuery.message.chat.id,
      `Please reply with the reason you cannot do ${assignment.roleName}.`
    );
  }
}

async function handleTelegramWebhook(request, env) {
  const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!env.TELEGRAM_WEBHOOK_SECRET || secretHeader !== env.TELEGRAM_WEBHOOK_SECRET) {
    return jsonResponse({ error: "Unauthorized" }, { status: 401 });
  }

  const update = await readJson(request);
  const isNewUpdate = await tryRecordProcessedUpdate(env, update.update_id);
  if (!isNewUpdate) {
    return jsonResponse({ ok: true });
  }

  if (update.message?.chat) {
    await upsertTelegramChat(env, update.message.chat);
    if ((update.message.chat.type === "group" || update.message.chat.type === "supergroup")
      && update.message.text?.trim() === "/setsummarygroup") {
      const chat = await setSummaryChatTarget(env, update.message.chat);
      await sendGroupMessage(
        env,
        update.message.chat.id,
        `This group is now set as the Sabha summary destination: ${chat.title || "current group"}.`
      );
      return jsonResponse({ ok: true });
    }
    if (update.message.chat.type !== "private") {
      return jsonResponse({ ok: true });
    }
    const session = await getBotSession(env, update.message.chat.id);

    if (update.message.text?.startsWith("/start")) {
      if (await isTelegramAdmin(env, update.message.from?.id ?? update.message.chat.id)) {
        await syncAdminCommands(env, update.message.from?.id ?? update.message.chat.id, true);
      }
      await processStartCommand(env, update.message);
      return jsonResponse({ ok: true });
    }

    if (update.message.text?.startsWith("/") && await handleAdminCommand(env, update.message)) {
      return jsonResponse({ ok: true });
    }

    if (session?.state?.startsWith("admin_") && await handleAdminText(env, update.message, session, { sendSabhaSummary })) {
      return jsonResponse({ ok: true });
    }

    if (update.message.text?.trim().split(/[\s@]/)[0] === "/admin") {
      if (!(await isTelegramAdmin(env, update.message.from?.id ?? update.message.chat.id))) {
        await sendDirectMessage(env, update.message.chat.id, "Sorry, you don't have admin access. Ask the coordinator to enable it for you.");
      } else {
        await syncAdminCommands(env, update.message.from?.id ?? update.message.chat.id, true);
        await sendDirectMessage(env, update.message.chat.id, "Jay Swaminarayan. Tap below to open the Kishore Sabha admin panel, or use /menu for quick actions here in the chat.", {
          reply_markup: telegramReplyMarkup([[{ text: "Open admin panel", web_app: { url: dashboardUrl(env) } }]])
        });
      }
      return jsonResponse({ ok: true });
    }

    if (update.message.text?.startsWith("/register")) {
      await saveBotSession(env, update.message.chat.id, "register_first_name", {});
      await sendDirectMessage(env, update.message.chat.id, "Jay Swaminarayan. What is your first name?");
      return jsonResponse({ ok: true });
    }

    if (await processRegistrationMessage(env, update.message, session)) {
      return jsonResponse({ ok: true });
    }
  }

  if (update.callback_query) {
    await processCallbackQuery(env, update.callback_query);
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ ok: true });
}

async function runScheduledJobs(controller, env) {
  const now = dayjs();
  const localNow = now.tz(env.TIMEZONE || "America/Los_Angeles");

  const pending = await getPendingFollowUpAssignments(env, now);
  for (const assignment of pending) {
    if (controller.signal.aborted) {
      return;
    }
    const sabhaWeek = await getSabhaWeekById(env, assignment.sabhaWeekId);
    const followUpText = await buildAssignmentFollowUpMessage(env, assignment, sabhaWeek);
    await sendAssignmentFollowUp(env, assignment, followUpText);
    await markFollowUpSent(env, assignment.id);
  }

  const dueAttendanceSessions = await finalizeAttendanceForDueSessions(env, now);
  for (const session of dueAttendanceSessions) {
    if (controller.signal.aborted) {
      return;
    }
    try {
      await sendAttendanceReport(env, session.id, session.sabhaWeekId);
    } catch (error) {
      console.error("Attendance report send failed:", error);
    }
  }

  const snapshot = await getReminderSnapshot(env, now);
  if (!snapshot.shouldRemind || !snapshot.coordinator?.telegramChatId) {
    return;
  }

  if (localNow.day() === 6 && localNow.hour() === 20) {
    const reminderKey = `weekly:${localNow.format("YYYY-MM-DD")}`;
    if ((await getSetting(env, "last_weekly_reminder_key")) !== reminderKey) {
      await sendDirectMessage(env, snapshot.coordinator.telegramChatId, "Jay Swaminarayan. Please create next week's Kishore Sabha syllabus.");
      await setSetting(env, "last_weekly_reminder_key", reminderKey);
    }
  }

  if (localNow.hour() === 12) {
    const reminderKey = `daily:${localNow.format("YYYY-MM-DD")}`;
    if ((await getSetting(env, "last_daily_reminder_key")) !== reminderKey) {
      await sendDirectMessage(env, snapshot.coordinator.telegramChatId, "Jay Swaminarayan. There is still no upcoming Kishore Sabha scheduled. Please create next week's Sabha syllabus.");
      await setSetting(env, "last_daily_reminder_key", reminderKey);
    }
  }
}

function dashboardUrl(env) {
  return env.DASHBOARD_URL || `${env.GITHUB_PAGES_ORIGIN}/sabha-bot-dashboard/`;
}

async function routeApi(request, env, url) {
  const { pathname } = url;
  const method = request.method;

  if (pathname === "/api/health" && method === "GET") {
    return jsonResponse({
      ok: true,
      telegramConfigured: Boolean(env.TELEGRAM_BOT_TOKEN),
      timezone: env.TIMEZONE || "America/Los_Angeles"
    });
  }

  if (pathname === "/api/auth/login" && method === "POST") {
    const body = await readJson(request);
    if (!env.ADMIN_PASSWORD || body.password !== env.ADMIN_PASSWORD) {
      return errorResponse(new Error("Invalid password."), 401);
    }
    const token = await createAuthToken(env);
    return jsonResponse({ token });
  }

  if (pathname === "/api/auth/telegram" && method === "POST") {
    const body = await readJson(request);
    const user = await verifyTelegramInitData(body.initData, env);
    if (!user?.id) {
      return errorResponse(new Error("Telegram sign-in could not be verified."), 401);
    }
    if (!(await isTelegramAdmin(env, user.id))) {
      return errorResponse(new Error("Your Telegram account does not have admin access."), 403);
    }
    return jsonResponse({ token: await createAuthToken(env, `tg:${user.id}`) });
  }

  const auth = await requireAuth(request, env);
  if (!auth) {
    return unauthorized();
  }
  const telegramSubject = typeof auth.sub === "string" && auth.sub.startsWith("tg:") ? auth.sub.slice(3) : null;
  const adminRole = telegramSubject ? await getAdminRole(env, telegramSubject) : "coordinator";
  if (!adminRole) {
    return unauthorized();
  }
  const canManageAdmins = adminRole === "coordinator";

  if (pathname === "/api/admins" && method === "GET") {
    return jsonResponse({ admins: await listAdmins(env), canManage: canManageAdmins, role: adminRole });
  }
  if (pathname === "/api/admins" && method === "POST") {
    if (!canManageAdmins) {
      return errorResponse(new Error("Only a Kishore Coordinator can add admins."), 403);
    }
    const body = await readJson(request);
    try {
      await addAdmin(env, body.telegramId, body.name, body.role, telegramSubject || "password");
      await syncAdminCommands(env, body.telegramId, true);
    } catch (error) {
      return errorResponse(error);
    }
    return jsonResponse({ admins: await listAdmins(env), canManage: true, role: adminRole }, { status: 201 });
  }
  const adminIdMatch = pathname.match(/^\/api\/admins\/(\d+)$/);
  if (adminIdMatch && method === "DELETE") {
    if (!canManageAdmins) {
      return errorResponse(new Error("Only a Kishore Coordinator can remove admins."), 403);
    }
    if (getOwnerIds(env).includes(adminIdMatch[1])) {
      return errorResponse(new Error("The owner cannot be removed."), 400);
    }
    await removeAdmin(env, adminIdMatch[1]);
    await syncAdminCommands(env, adminIdMatch[1], false);
    return jsonResponse({ admins: await listAdmins(env), canManage: true, role: adminRole });
  }

  if (pathname === "/api/bootstrap" && method === "GET") {
    return jsonResponse({
      overview: await getOverview(env),
      attendance: await getAttendanceOverview(env),
      people: await getPeople(env),
      roles: await getRoles(env),
      templates: await getTemplates(env),
      history: await getHistory(env),
      botUsername: env.BOT_USERNAME || ""
    });
  }

  if (pathname === "/api/overview" && method === "GET") {
    return jsonResponse(await getOverview(env));
  }

  if (pathname === "/api/people" && method === "GET") {
    return jsonResponse(await getPeople(env));
  }

  if (pathname === "/api/people" && method === "POST") {
    return jsonResponse(await createPerson(env, await readJson(request)), { status: 201 });
  }

  const personIdMatch = pathname.match(/^\/api\/people\/(\d+)$/);
  if (personIdMatch && method === "PUT") {
    return jsonResponse(await updatePerson(env, Number(personIdMatch[1]), await readJson(request)));
  }
  if (personIdMatch && method === "DELETE") {
    await deletePerson(env, Number(personIdMatch[1]));
    return new Response(null, { status: 204 });
  }

  const linkTokenMatch = pathname.match(/^\/api\/people\/(\d+)\/link-token$/);
  if (linkTokenMatch && method === "POST") {
    return jsonResponse(await generateLinkToken(env, Number(linkTokenMatch[1])));
  }

  const messageMatch = pathname.match(/^\/api\/people\/(\d+)\/message$/);
  if (messageMatch && method === "POST") {
    const person = await getPersonById(env, Number(messageMatch[1]));
    if (!person) {
      return notFound();
    }
    if (!person.telegramChatId) {
      return errorResponse(new Error("This person has not linked Telegram yet."));
    }
    const body = await readJson(request);
    const response = await sendDirectMessage(env, person.telegramChatId, String(body.message || "").trim());
    return jsonResponse({ ok: true, messageId: response.message_id });
  }

  if (pathname === "/api/group/message" && method === "POST") {
    const summaryChat = await getSummaryChat(env);
    if (!summaryChat?.chatId) {
      return errorResponse(new Error("No summary group is connected yet."));
    }
    const body = await readJson(request);
    const response = await sendGroupMessage(env, summaryChat.chatId, String(body.message || "").trim());
    return jsonResponse({ ok: true, messageId: response.message_id, summaryChat });
  }

  if (pathname === "/api/roles" && method === "GET") {
    return jsonResponse(await getRoles(env));
  }

  if (pathname === "/api/templates" && method === "GET") {
    return jsonResponse(await getTemplates(env));
  }

  const templateMatch = pathname.match(/^\/api\/templates\/(\d+)$/);
  if (templateMatch && method === "PUT") {
    const body = await readJson(request);
    return jsonResponse(await updateTemplate(env, Number(templateMatch[1]), body.templateText));
  }

  if (pathname === "/api/history" && method === "GET") {
    return jsonResponse(await getHistory(env));
  }

  if (pathname === "/api/attendance" && method === "GET") {
    return jsonResponse(await getAttendanceOverview(env));
  }

  if (pathname === "/api/sabha-weeks" && method === "POST") {
    return jsonResponse(await createSabhaWeek(env, await readJson(request)), { status: 201 });
  }

  const weekMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)$/);
  if (weekMatch && method === "GET") {
    const week = await getSabhaWeekById(env, Number(weekMatch[1]));
    return week ? jsonResponse(week) : notFound();
  }
  if (weekMatch && method === "PUT") {
    return jsonResponse(await updateSabhaWeek(env, Number(weekMatch[1]), await readJson(request)));
  }
  if (weekMatch && method === "DELETE") {
    await deleteSabhaWeek(env, Number(weekMatch[1]));
    return new Response(null, { status: 204 });
  }

  const attachmentUploadMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/roles\/(\d+)\/attachments$/);
  if (attachmentUploadMatch && method === "POST") {
    if (!env.BUCKET) {
      return errorResponse(new Error("File storage is not set up yet."), 500);
    }
    const weekId = Number(attachmentUploadMatch[1]);
    const roleId = Number(attachmentUploadMatch[2]);
    if (!(await getSabhaWeekById(env, weekId))) {
      return notFound();
    }
    const form = await request.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") {
      return errorResponse(new Error("Choose a PDF or image to attach."));
    }
    const name = String(file.name || "attachment").replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 150);
    const isAllowed = file.type === "application/pdf" || file.type.startsWith("image/") || /\.(pdf|jpe?g|png|heic|heif|webp|gif)$/i.test(name);
    if (!isAllowed) {
      return errorResponse(new Error("Only PDF or image files can be attached."));
    }
    if (file.size > 15 * 1024 * 1024) {
      return errorResponse(new Error("File is too large. The limit is 15 MB."));
    }
    const contentType = file.type || (name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream");
    const r2Key = `weeks/${weekId}/${crypto.randomUUID()}-${name}`;
    await env.BUCKET.put(r2Key, file.stream(), { httpMetadata: { contentType } });
    const attachment = await createAttachment(env, { sabhaWeekId: weekId, roleId, fileName: name, contentType, size: file.size, r2Key });
    const { r2Key: _omit, ...publicAttachment } = attachment;
    return jsonResponse(publicAttachment, { status: 201 });
  }

  const attachmentMatch = pathname.match(/^\/api\/attachments\/(\d+)$/);
  if (attachmentMatch && method === "GET") {
    const attachment = await getAttachmentById(env, Number(attachmentMatch[1]));
    const object = attachment && env.BUCKET ? await env.BUCKET.get(attachment.r2Key) : null;
    if (!object) {
      return notFound();
    }
    return new Response(object.body, {
      headers: {
        "Content-Type": attachment.contentType,
        "Content-Disposition": `inline; filename="${encodeURIComponent(attachment.fileName)}"`
      }
    });
  }
  if (attachmentMatch && method === "DELETE") {
    await deleteAttachment(env, Number(attachmentMatch[1]));
    return new Response(null, { status: 204 });
  }

  const scheduleMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/schedule\.xlsx$/);
  if (scheduleMatch && (method === "GET" || method === "POST")) {
    const data = await buildScheduleData(env, Number(scheduleMatch[1]));
    if (!data) {
      return notFound();
    }
    const bytes = buildScheduleXlsx(data.schedule);
    const fileName = `Sabha Schedule ${data.week.sabhaDate}.xlsx`;
    const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    if (method === "POST") {
      if (!telegramSubject) {
        return errorResponse(new Error("Open the dashboard from Telegram to receive the file there."));
      }
      await sendBinaryDocument(env, telegramSubject, fileName, bytes, contentType, `Sabha schedule for ${data.schedule.dateLabel}`);
      return jsonResponse({ ok: true });
    }
    return new Response(bytes, {
      headers: { "Content-Type": contentType, "Content-Disposition": `attachment; filename="${fileName}"` }
    });
  }

  const weekAssignmentsMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/assignments$/);
  if (weekAssignmentsMatch && method === "PUT") {
    const body = await readJson(request);
    return jsonResponse(await upsertAssignments(env, Number(weekAssignmentsMatch[1]), body.assignments || []));
  }

  const weekSendMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/send$/);
  if (weekSendMatch && method === "POST") {
    return jsonResponse(await sendAssignments(env, Number(weekSendMatch[1])));
  }

  const weekAttendanceMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/attendance$/);
  if (weekAttendanceMatch && method === "GET") {
    const week = await getAttendanceWeek(env, Number(weekAttendanceMatch[1]));
    return week ? jsonResponse(week) : notFound();
  }
  if (weekAttendanceMatch && method === "PUT") {
    return jsonResponse(await upsertAttendanceManual(env, Number(weekAttendanceMatch[1]), (await readJson(request)).records || []));
  }

  const weekAttendanceSessionMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/attendance\/session$/);
  if (weekAttendanceSessionMatch && method === "POST") {
    const body = await readJson(request);
    return jsonResponse(await ensureAttendanceSession(env, Number(weekAttendanceSessionMatch[1]), { refresh: Boolean(body.refresh) }));
  }
  if (weekAttendanceSessionMatch && method === "PUT") {
    const body = await readJson(request);
    return jsonResponse(await updateAttendanceSession(env, Number(weekAttendanceSessionMatch[1]), body));
  }

  const weekAttendanceReportMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/attendance\/report$/);
  if (weekAttendanceReportMatch && method === "POST") {
    const weekId = Number(weekAttendanceReportMatch[1]);
    const session = await ensureAttendanceSession(env, weekId);
    await finalizeAttendanceForDueSessions(env, dayjs(session.expiresAt));
    const response = await sendAttendanceReport(env, session.id, weekId);
    return jsonResponse({ ok: true, messageId: response.message_id });
  }

  const weekSummaryMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/summary$/);
  if (weekSummaryMatch && method === "GET") {
    const sabhaWeek = await getSabhaWeekById(env, Number(weekSummaryMatch[1]));
    if (!sabhaWeek) {
      return notFound();
    }
    const summary = await getSabhaSummaryByWeekId(env, sabhaWeek.id) || {
      sabhaWeekId: sabhaWeek.id,
      messageText: buildDefaultSummaryMessage(sabhaWeek, env),
      sentAt: null,
      sendCount: 0,
      telegramMessageId: null
    };
    return jsonResponse({
      ...summary,
      sendHistory: await getSabhaSummarySendHistory(env, sabhaWeek.id)
    });
  }
  if (weekSummaryMatch && method === "PUT") {
    const sabhaWeek = await getSabhaWeekById(env, Number(weekSummaryMatch[1]));
    if (!sabhaWeek) {
      return notFound();
    }
    return jsonResponse(await upsertSabhaSummary(env, sabhaWeek.id, await readJson(request)));
  }

  const weekSummarySendMatch = pathname.match(/^\/api\/sabha-weeks\/(\d+)\/summary\/send$/);
  if (weekSummarySendMatch && method === "POST") {
    const sabhaWeek = await getSabhaWeekById(env, Number(weekSummarySendMatch[1]));
    if (!sabhaWeek) {
      return notFound();
    }
    const result = await sendSabhaSummary(env, sabhaWeek.id, await readJson(request));
    return jsonResponse({
      ok: true,
      sabhaWeekId: sabhaWeek.id,
      summary: result.summary,
      summaryChat: result.summaryChat
    });
  }

  return notFound();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return corsPreflight(request, env);
    }

    let response;
    try {
      if (url.pathname === "/telegram/webhook" && request.method === "POST") {
        response = await handleTelegramWebhook(request, env);
      } else {
        response = await routeApi(request, env, url);
      }
    } catch (error) {
      console.error(error);
      response = errorResponse(error, error.status || 500);
    }

    return addCorsHeaders(response, request, env);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduledJobs(controller, env));
  }
};
