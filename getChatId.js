require("dotenv").config();

const TelegramBot = require("node-telegram-bot-api");

const bot = new TelegramBot(
  process.env.TELEGRAM_BOT_TOKEN,
  {
    polling: false
  }
);

bot
  .getUpdates()
  .then((updates) => {
    console.log(JSON.stringify(updates, null, 2));
  })
  .catch((err) => {
    console.error(err);
  });