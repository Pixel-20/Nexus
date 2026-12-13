# Nexus

Personal memory assistant on Telegram or WhatsApp. See CLAUDE.md for the design.

## Switching channels

One channel is active at a time, chosen by `CHANNEL` in the env (`.env.local` locally, Vercel project settings in production). Only the active channel's variables are required; the other channel's webhook returns 404.

**Telegram** (`CHANNEL=telegram`):

```
CHANNEL=telegram
TELEGRAM_BOT_TOKEN=<from @BotFather>
TELEGRAM_WEBHOOK_SECRET=<1-256 chars of A-Z a-z 0-9 _ ->
ALLOWED_TELEGRAM_IDS=<your numeric Telegram user id, comma-separated for more>
```

1. Send `/start` to the bot, then `npx tsx scripts/telegram.ts my-id` to get your id (this removes the webhook).
2. Deploy with the variables above, then `npx tsx scripts/telegram.ts set-webhook` (uses `APP_URL`) and `npx tsx scripts/telegram.ts commands`.
3. `npx tsx scripts/telegram.ts info` shows the webhook URL, pending updates and the last delivery error.

**WhatsApp** (`CHANNEL=whatsapp`, the default): set `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` and `ALLOWED_WA_IDS`; the Meta webhook points at `APP_URL/api/whatsapp/webhook`.

Users are stored per channel (`users.channel` + `external_id`), so switching starts a fresh user on the new channel; the old channel's data stays in the database. The 24-hour reply window (pending notes) applies to WhatsApp only.

---

This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
