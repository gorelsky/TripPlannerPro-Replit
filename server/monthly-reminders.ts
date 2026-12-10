import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { sendEmail, generateMonthlyTripReminderEmail } from "./email-service";

const TIME_ZONE = process.env.MONTHLY_REMINDER_TIMEZONE || "Europe/Moscow";
const SEND_HOUR = 15;
const REMINDER_DAYS = new Set([10, 23]);
let tableReady: Promise<void> | null = null;
let schedulerStarted = false;

type LocalNow = {
  year: string;
  month: string;
  day: number;
  hour: number;
  periodKey: string;
  nextMonthLabel: string;
};

function getLocalNow(date = new Date()): LocalNow {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const year = values.year;
  const month = values.month;
  const day = Number(values.day);
  const hour = Number(values.hour);
  const nextMonthDate = new Date(Date.UTC(Number(year), Number(month) - 1 + 1, 1));
  const nextMonthLabel = new Intl.DateTimeFormat("ru-RU", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  }).format(nextMonthDate);
  return {
    year,
    month,
    day,
    hour,
    periodKey: `${year}-${month}`,
    nextMonthLabel: nextMonthLabel.charAt(0).toUpperCase() + nextMonthLabel.slice(1),
  };
}

async function ensureTable() {
  if (!tableReady) {
    tableReady = db.execute(sql`
      CREATE TABLE IF NOT EXISTS trip_planner_monthly_reminder_sends (
        id varchar PRIMARY KEY,
        period_key varchar(7) NOT NULL,
        reminder_day integer NOT NULL,
        user_id varchar NOT NULL,
        email text NOT NULL,
        full_name text NOT NULL,
        status text NOT NULL DEFAULT 'pending',
        attempts integer NOT NULL DEFAULT 0,
        error text,
        sent_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (period_key, reminder_day, user_id)
      )
    `).then(() => undefined);
  }
  return tableReady;
}

async function claimPending(periodKey: string, reminderDay: number) {
  const result = await db.execute(sql`
    WITH candidate AS (
      SELECT id
      FROM trip_planner_monthly_reminder_sends
      WHERE period_key = ${periodKey}
        AND reminder_day = ${reminderDay}
        AND status = 'pending'
      ORDER BY full_name, email
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE trip_planner_monthly_reminder_sends AS sends
    SET status = 'sending',
        attempts = sends.attempts + 1,
        updated_at = now()
    FROM candidate
    WHERE sends.id = candidate.id
    RETURNING sends.id, sends.user_id, sends.email, sends.full_name
  `);
  return result.rows[0] as { id: string; user_id: string; email: string; full_name: string } | undefined;
}

async function processReminder(periodKey: string, reminderDay: number, nextMonthLabel: string) {
  const users = (await storage.getAllUsers()).filter(
    (user) => user.employmentStatus === "active" && user.email.trim().length > 0,
  );
  for (const user of users) {
    await db.execute(sql`
      INSERT INTO trip_planner_monthly_reminder_sends
        (id, period_key, reminder_day, user_id, email, full_name, status)
      VALUES
        (${randomUUID()}, ${periodKey}, ${reminderDay}, ${user.id}, ${user.email}, ${user.fullName}, 'pending')
      ON CONFLICT (period_key, reminder_day, user_id) DO NOTHING
    `);
  }

  while (true) {
    const recipient = await claimPending(periodKey, reminderDay);
    if (!recipient) break;
    const subject = reminderDay === 23
      ? "Важно: осталось 2 дня для внесения плановых командировок"
      : "Напоминание: внесите плановые командировки на следующий месяц";
    try {
      const sent = await sendEmail({
        to: recipient.email,
        subject,
        html: generateMonthlyTripReminderEmail(recipient.full_name, reminderDay, nextMonthLabel),
      });
      if (!sent) throw new Error("SMTP delivery was not accepted");
      await db.execute(sql`
        UPDATE trip_planner_monthly_reminder_sends
        SET status = 'sent', sent_at = now(), error = NULL, updated_at = now()
        WHERE id = ${recipient.id}
      `);
      console.log(`[MONTHLY-REMINDER] Sent ${reminderDay} reminder to ${recipient.email}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await db.execute(sql`
        UPDATE trip_planner_monthly_reminder_sends
        SET status = 'failed', error = ${message}, updated_at = now()
        WHERE id = ${recipient.id}
      `);
      console.error(`[MONTHLY-REMINDER] Failed for ${recipient.email}:`, error);
    }
  }
}

export async function runMonthlyReminderScheduler(now = new Date()) {
  const localNow = getLocalNow(now);
  if (!REMINDER_DAYS.has(localNow.day) || localNow.hour < SEND_HOUR) return;
  await ensureTable();
  await processReminder(localNow.periodKey, localNow.day, localNow.nextMonthLabel);
}

export function createMonthlyReminderScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const run = () => runMonthlyReminderScheduler().catch((error) => {
    console.error("[MONTHLY-REMINDER] Scheduler failed:", error);
  });
  void run();
  const interval = setInterval(run, 60_000);
  interval.unref?.();
  console.log(`[MONTHLY-REMINDER] Scheduler enabled for days 10 and 23 at ${SEND_HOUR}:00 ${TIME_ZONE}`);
}
