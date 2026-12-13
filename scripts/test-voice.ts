/**
 * Analyzes a voice note (transcript + intent + understanding, one call) with the same code the app uses, to check for real
 * that Gemini accepts WhatsApp's OGG/Opus audio:
 *
 *   npx tsx scripts/test-voice.ts [path]        (default: ./samples/voice.ogg)
 *
 * Sends the file as inlineData with mimeType "audio/ogg" (what process-message
 * does). Checked on 2026-12-13 with an OGG/Opus file: accepted directly, so no
 * MP3 conversion is used. If this ever reports a rejection, the ffmpeg fallback is needed.
 * Prints the transcript, so only use samples you are happy to see in your terminal.
 */
import { config } from "dotenv";

config({ path: ".env.local", quiet: true });

async function main() {
  const path = process.argv[2] ?? "samples/voice.ogg";
  const { readFile } = await import("node:fs/promises");
  const { waitOnRateLimits } = await import("@/lib/ai/rate-limit");
  waitOnRateLimits(); // shared limiter: wait for a free slot instead of failing
  const { analyzeVoiceNote } = await import("@/lib/ai/media");
  const { env } = await import("@/lib/env");

  const data = await readFile(path);
  console.log(`File: ${path} (${data.byteLength} bytes)`);
  const magic = data.subarray(0, 4).toString("latin1");
  const codec = data.subarray(0, 64).toString("latin1").includes("OpusHead") ? "Opus" : "unknown codec";
  console.log(`Container: ${magic === "OggS" ? "OGG" : "not OGG"}, ${codec}`);

  console.log('Sending as inlineData, mimeType "audio/ogg"…');
  try {
    const t = await analyzeVoiceNote(data, "audio/ogg", { now: new Date(), timezone: env.DEFAULT_TIMEZONE });
    console.log("✅ Gemini accepted the file as audio/ogg");
    console.log(JSON.stringify(t, null, 2));
  } catch (err) {
    const e = err as { status?: unknown; message?: unknown; name?: unknown };
    console.log(`❌ Gemini rejected it: ${String(e.name)} status=${String(e.status)} ${String(e.message).slice(0, 300)}`);
    console.log("   → the ffmpeg MP3 fallback would be needed.");
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : err);
  process.exit(1);
});
