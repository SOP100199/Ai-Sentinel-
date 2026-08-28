/**
 * telegram.js — AI Sentinel Telegram interface + alert service
 *
 * Telegram responsibilities:
 *
 * 1. COMMAND INPUT
 *    Telegram -> central processCommand()
 *
 * 2. ALERT OUTPUT
 *    AI Sentinel -> Telegram
 *
 * There is NO separate Sentinel / IoT command router here.
 * The backend remains the command authority.
 */

const TelegramBot = require("node-telegram-bot-api");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;

// Primary chat used for automatic alerts.
// Commands themselves are NOT restricted to this chat.
const ALERT_CHAT_ID = process.env.TELEGRAM_CHAT_ID || null;

let bot = null;
let initialized = false;

// ------------------------------------------------------------
// Initialization
// ------------------------------------------------------------

function initTelegram(processCommand) {
  if (initialized) {
    return bot;
  }

  if (!TOKEN) {
    console.log(
      "[Telegram] TELEGRAM_BOT_TOKEN not configured."
    );

    return null;
  }

  bot = new TelegramBot(TOKEN, {
    polling: true,
  });

  initialized = true;

  console.log("[Telegram] Bot started.");

  // ----------------------------------------------------------
  // Incoming Telegram messages
  // ----------------------------------------------------------

  bot.on("message", async (msg) => {
  try {
    if (!msg.text) return;

    const chatId = String(msg.chat.id);
    const text = msg.text.trim();

    console.log(
      `[Telegram] ${chatId}: ${text}`
    );

    let liveMessage = null;
    let liveText = "";
    let lastUpdate = 0;

    // --------------------------------------------------------
    // Send typing indicator
    // --------------------------------------------------------

    await bot.sendChatAction(
      chatId,
      "typing"
    );

    // --------------------------------------------------------
    // Keep typing indicator alive while Ollama generates
    // --------------------------------------------------------

    const typingInterval = setInterval(() => {
      bot.sendChatAction(
        chatId,
        "typing"
      ).catch(() => {});
    }, 4000);

    // --------------------------------------------------------
    // Process through central router
    // --------------------------------------------------------

    const result = await processCommand({
      source: "telegram",
      text,

      onAssistantChunk: async (chunk) => {

        // First chunk:
        // create the Telegram message.
        if (!liveMessage) {

          liveText = chunk;

          liveMessage = await bot.sendMessage(
            chatId,
            `🤖 ${liveText}`
          );

          lastUpdate = Date.now();

          return;
        }

        liveText = chunk;

        // ----------------------------------------------------
        // Rate-limit edits.
        //
        // Don't edit Telegram on every token.
        // ----------------------------------------------------

        const now = Date.now();

        if (
          now - lastUpdate < 700
        ) {
          return;
        }

        lastUpdate = now;

        try {

          await bot.editMessageText(
            `🤖 ${liveText}`,
            {
              chat_id: chatId,
              message_id:
                liveMessage.message_id,
            }
          );

        } catch (error) {

          // Ignore harmless duplicate/no-change errors.
          if (
            !String(error.message)
              .toLowerCase()
              .includes("message is not modified")
          ) {
            console.error(
              "[Telegram] Stream update error:",
              error.message
            );
          }
        }
      },
    });

    clearInterval(
      typingInterval
    );

    // --------------------------------------------------------
    // Assistant result
    // --------------------------------------------------------

    if (
      result &&
      result.mode === "ASSISTANT"
    ) {

      const finalText =
        result.message ||
        liveText ||
        "No response.";

      // If no stream message was created,
      // send the final response normally.
      if (!liveMessage) {

        await bot.sendMessage(
          chatId,
          `🤖 ${finalText}`
        );

      }

      // Otherwise make sure the final text
      // is present.
      else if (
        finalText !== liveText
      ) {

        try {

          await bot.editMessageText(
            `🤖 ${finalText}`,
            {
              chat_id: chatId,
              message_id:
                liveMessage.message_id,
            }
          );

        } catch (error) {

          console.error(
            "[Telegram] Final edit error:",
            error.message
          );
        }
      }

      console.log(
        `[Telegram] Assistant stream completed for ${chatId}`
      );

      return;
    }

    // --------------------------------------------------------
    // Sentinel / IoT
    // --------------------------------------------------------

    if (result && result.success) {

      await bot.sendMessage(
        chatId,
        `✅ ${
          result.message ||
          "Command executed."
        }\n\nMode: ${
          result.mode ||
          "UNKNOWN"
        }`
      );

      return;
    }

    // --------------------------------------------------------
    // Failure
    // --------------------------------------------------------

    if (result) {

      await bot.sendMessage(
        chatId,
        `❌ ${
          result.reason ||
          "Command failed."
        }`
      );
    }

  } catch (error) {

    console.error(
      "[Telegram] Message error:",
      error
    );

    try {

      await bot.sendMessage(
        msg.chat.id,
        "⚠️ AI Sentinel encountered an internal error."
      );

    } catch (_) {}
  }
});

  // ----------------------------------------------------------
  // Polling error
  // ----------------------------------------------------------

  bot.on("polling_error", (error) => {
    console.error(
      "[Telegram] Polling error:",
      error.message
    );
  });

  return bot;
}

// ============================================================
// ALERT SYSTEM
// ============================================================

async function sendAlert(
  message,
  options = {}
) {

  if (!bot) {
    console.warn(
      "[Telegram] Alert ignored: bot is not initialized."
    );

    return false;
  }

  const chatId =
    options.chatId ||
    ALERT_CHAT_ID;

  if (!chatId) {
    console.warn(
      "[Telegram] No alert chat ID configured."
    );

    return false;
  }

  try {

    await bot.sendMessage(
      chatId,
      message
    );

    console.log(
      `[Telegram] Alert sent to ${chatId}`
    );

    return true;

  } catch (error) {

    console.error(
      "[Telegram] Alert failed:",
      error.message
    );

    return false;
  }
}

// ============================================================
// Convenience alert functions
// ============================================================

async function sendSecurityAlert(message) {

  return sendAlert(
    `🚨 SECURITY ALERT\n\n${message}`
  );
}


async function sendSystemAlert(message) {

  return sendAlert(
    `⚠️ SYSTEM ALERT\n\n${message}`
  );
}


async function sendInfo(message) {

  return sendAlert(
    `ℹ️ AI SENTINEL\n\n${message}`
  );
}

// ============================================================
// Shutdown
// ============================================================

async function stopTelegram() {

  if (!bot) {
    return;
  }

  try {

    await bot.stopPolling();

    console.log(
      "[Telegram] Bot stopped."
    );

  } catch (error) {

    console.error(
      "[Telegram] Stop error:",
      error.message
    );
  }

  bot = null;
  initialized = false;
}

// ============================================================
// Public API
// ============================================================

module.exports = {
  initTelegram,
  sendAlert,
  sendSecurityAlert,
  sendSystemAlert,
  sendInfo,
  stopTelegram,
};