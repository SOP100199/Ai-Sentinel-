"use strict";

const TelegramBot =
    require("node-telegram-bot-api");


let bot = null;

let commandHandler = null;

let initialized = false;


function initTelegram(handler) {

    if (initialized) {

        return bot;
    }


    commandHandler =
        handler;


    const token =
        String(
            process.env.TELEGRAM_BOT_TOKEN ||
            ""
        ).trim();


    const allowedChat =
        String(
            process.env.TELEGRAM_CHAT_ID ||
            ""
        ).trim();


    if (!token) {

        console.log(
            "[Telegram] token missing - disabled"
        );

        return null;
    }


    bot =
        new TelegramBot(
            token,
            {
                polling: true
            }
        );


    initialized = true;


    console.log(
        "[Telegram] Bot started."
    );


    bot.on(
        "polling_error",
        error => {

            console.error(
                "[Telegram] polling error:",
                error.message
            );
        }
    );


    bot.on(
        "error",
        error => {

            console.error(
                "[Telegram] error:",
                error.message
            );
        }
    );


    bot.on(
        "message",
        async message => {

            if (!message?.text) {

                return;
            }


            const chatId =
                String(
                    message.chat.id
                );


            // Security: only your configured chat.
            if (
                allowedChat &&
                chatId !== allowedChat
            ) {

                await bot.sendMessage(
                    chatId,

                    "⛔ Unauthorized chat."
                ).catch(() => {});

                return;
            }


            if (
                typeof commandHandler !==
                "function"
            ) {

                return;
            }


            try {

                const result =
                    await commandHandler(
                        message.text
                    );


                if (
                    result?.mode ===
                    "ASSISTANT"
                ) {

                    await bot.sendMessage(
                        chatId,

                        String(
                            result.message ||
                            "No response."
                        ).substring(
                            0,
                            4000
                        )
                    );

                    return;
                }


                if (
                    result?.success
                ) {

                    await bot.sendMessage(
                        chatId,

                        `✅ ${
                            result.message ||
                            result.command ||
                            "Command executed"
                        }`
                    );

                } else {

                    await bot.sendMessage(
                        chatId,

                        `❌ ${
                            result?.reason ||
                            "Command failed"
                        }`
                    );
                }

            } catch (error) {

                console.error(
                    "[Telegram] command error:",
                    error
                );


                await bot.sendMessage(

                    chatId,

                    `❌ ${
                        error.message ||
                        "Command processing error"
                    }`

                ).catch(() => {});
            }
        }
    );


    return bot;
}


// ============================================================
// SEND MESSAGE
// ============================================================

async function sendMessage(message) {

    if (!bot) {

        console.warn(
            "[Telegram] bot not running"
        );

        return false;
    }


    const chatId =
        String(
            process.env.TELEGRAM_CHAT_ID ||
            ""
        ).trim();


    if (!chatId) {

        console.warn(
            "[Telegram] TELEGRAM_CHAT_ID missing"
        );

        return false;
    }


    try {

        await bot.sendMessage(

            chatId,

            String(message)
                .substring(0, 4000)
        );


        return true;

    } catch (error) {

        console.error(
            "[Telegram] send failed:",
            error.message
        );

        return false;
    }
}


async function sendAlert(message) {

    return sendMessage(
        message
    );
}


module.exports = {

    initTelegram,

    sendMessage,

    sendAlert
};