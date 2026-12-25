import { notifyClinicStaff } from "../../_shared/web-push.js";
import { syncPatientToDrive } from "../../_shared/google-drive-sync.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, max-age=0",
    "X-Content-Type-Options": "nosniff"
  }
});

function safeEqual(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

const CONNECTOR_TOKEN_SHA256 = "fe73e17d13138de84522ff6c438ccaca2f3b63d010e65ac62eccd31426fde57a";

async function authorized(request) {
  const header = request.headers.get("Authorization") || "";
  const supplied = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (supplied.length < 32 || supplied.length > 256) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(supplied));
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return safeEqual(CONNECTOR_TOKEN_SHA256, hash);
}

function clinicDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return values.year + "-" + values.month + "-" + values.day;
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  // The clinic is closed on Sundays; enforce this in the API, not only in the AI prompt.
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && date.getUTCDay() !== 0 && value >= clinicDate();
}

function validPhone(value) {
  return typeof value === "string" && /^\+[1-9]\d{7,14}$/.test(value);
}

async function getSlots(env, doctorId, date) {
  const { results } = await env.DB.prepare(
    "SELECT time FROM appointments WHERE doctor_id = ? AND date = ? AND status NOT IN ('cancelled', 'rejected', 'no_show')"
  ).bind(doctorId, date).all();
  const booked = new Set((results || []).map(row => Number(String(row.time).slice(0, 2))));
  let available = [];
  for (let hour = 11; hour <= 19; hour++) if (!booked.has(hour)) available.push(hour);
  if (date === clinicDate()) {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Karachi", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const currentMinutes = Number(values.hour) * 60 + Number(values.minute);
    available = available.filter(hour => hour * 60 > currentMinutes);
  }
  return available;
}

// WhatsApp requests arrive without a doctor. They are parked on this hidden
// (inactive) row until reception picks a doctor while accepting.
const UNASSIGNED = "Doctor not assigned";

async function unassignedDoctorId(env) {
  const find = () => env.DB.prepare("SELECT id FROM doctors WHERE name = ? AND is_active = 0").bind(UNASSIGNED).first();
  let row = await find();
  if (!row) {
    await env.DB.prepare("INSERT INTO doctors (name, title, is_active, sort_order) VALUES (?, 'Pending assignment', 0, 999)").bind(UNASSIGNED).run();
    row = await find();
  }
  return row.id;
}

// An hour is open while fewer requests exist than there are active doctors.
// One unassigned request per hour: the database allows one per doctor row.
async function getClinicSlots(env, date) {
  const holder = await unassignedDoctorId(env);
  const doctors = await env.DB.prepare("SELECT COUNT(*) AS total FROM doctors WHERE is_active = 1").first();
  const { results } = await env.DB.prepare(
    "SELECT time, doctor_id FROM appointments WHERE date = ? AND status NOT IN ('cancelled', 'rejected', 'no_show')"
  ).bind(date).all();
  const open = await getSlots(env, holder, date);
  return open.filter(hour =>
    (results || []).filter(row => Number(String(row.time).slice(0, 2)) === hour).length < Number(doctors?.total || 0));
}

export async function onRequestPost({ request, env, waitUntil }) {
  if (!(await authorized(request))) return json({ ok: false, error: "Unauthorized connector request." }, 401);
  if (!env.DB) return json({ ok: false, error: "Clinic database is unavailable." }, 503);
  const connectorState = await env.DB.prepare("SELECT enabled FROM crm_integration_settings WHERE id = 1").first().catch(() => null);
  if (Number(connectorState?.enabled || 0) !== 1) return json({ ok: false, error: "Clinic CRM connection is disabled." }, 403);

  let body;
  try {
    const raw = await request.arrayBuffer();
    if (raw.byteLength > 8192) return json({ ok: false, error: "Request too large." }, 413);
    body = JSON.parse(new TextDecoder().decode(raw) || "{}");
  } catch {
    return json({ ok: false, error: "Invalid JSON request." }, 400);
  }

  try {
    if (body.action === "doctors") {
      const { results } = await env.DB.prepare(
        "SELECT id, name, title FROM doctors WHERE is_active = 1 ORDER BY sort_order, id"
      ).all();
      return json({ ok: true, doctors: results || [] });
    }

    // Lets the assistant tell a customer whether their own WhatsApp request was
    // accepted. Only that number's upcoming requests, and only date/time/status.
    if (body.action === "status") {
      if (!validPhone(body.phone)) return json({ ok: false, error: "A valid WhatsApp phone is required." }, 400);
      const { results } = await env.DB.prepare(
        "SELECT a.date, a.time, a.status FROM appointments a JOIN patients p ON p.id = a.patient_id WHERE p.phone = ? AND a.booking_channel = 'whatsapp' AND a.date >= ? ORDER BY a.id DESC LIMIT 5"
      ).bind(body.phone, clinicDate()).all();
      return json({ ok: true, appointments: results || [] });
    }

    if (body.action === "slots" && body.doctor_id === undefined) {
      if (!validDate(body.date)) return json({ ok: false, error: "A valid future date is required." }, 400);
      return json({ ok: true, date: body.date, available_slots: await getClinicSlots(env, body.date) });
    }

    if (body.action === "slots") {
      const doctorId = Number(body.doctor_id);
      if (!Number.isSafeInteger(doctorId) || doctorId < 1 || !validDate(body.date)) {
        return json({ ok: false, error: "A valid doctor and future date are required." }, 400);
      }
      const doctor = await env.DB.prepare(
        "SELECT id FROM doctors WHERE id = ? AND is_active = 1"
      ).bind(doctorId).first();
      if (!doctor) return json({ ok: false, error: "Doctor not found." }, 404);
      return json({
        ok: true,
        date: body.date,
        doctor_id: doctorId,
        available_slots: await getSlots(env, doctorId, body.date)
      });
    }

    if (body.action !== "book") return json({ ok: false, error: "Unsupported appointment action." }, 400);

    const name = typeof body.name === "string" ? body.name.trim().slice(0, 120) : "";
    const phone = typeof body.phone === "string" ? body.phone.trim() : "";
    const assigned = body.doctor_id !== undefined;
    let doctorId = assigned ? Number(body.doctor_id) : 0;
    const hour = Number(body.time);
    const date = body.date;
    const externalId = typeof body.external_booking_id === "string" ? body.external_booking_id.trim().slice(0, 120) : "";

    if (!name || !validPhone(phone) || (assigned && (!Number.isSafeInteger(doctorId) || doctorId < 1)) ||
        !validDate(date) || !Number.isInteger(hour) || hour < 11 || hour > 19 || !externalId) {
      return json({ ok: false, error: "Name, valid WhatsApp phone, future date, time and booking reference are required." }, 400);
    }

    const existingBooking = await env.DB.prepare(
      "SELECT id, status, date, time, doctor_id FROM appointments WHERE external_booking_id = ?"
    ).bind(externalId).first();
    if (existingBooking) return json({ ok: true, duplicate: true, appointment: existingBooking });

    if (assigned) {
      const doctor = await env.DB.prepare(
        "SELECT id FROM doctors WHERE id = ? AND is_active = 1"
      ).bind(doctorId).first();
      if (!doctor) return json({ ok: false, error: "Selected doctor is no longer available." }, 409);
    } else {
      doctorId = await unassignedDoctorId(env);
    }

    const available = assigned ? await getSlots(env, doctorId, date) : await getClinicSlots(env, date);
    if (!available.includes(hour)) {
      return json({ ok: false, code: "SLOT_TAKEN", error: "That time is no longer available. Please choose another slot." }, 409);
    }

    let patient = await env.DB.prepare("SELECT id FROM patients WHERE phone = ?").bind(phone).first();
    let patientId;
    if (patient) {
      patientId = patient.id;
      await env.DB.prepare("UPDATE patients SET name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(name, patientId).run();
    } else {
      const insertedPatient = await env.DB.prepare("INSERT INTO patients (name, phone) VALUES (?, ?)").bind(name, phone).run();
      patientId = insertedPatient.meta.last_row_id;
    }

    const time = String(hour).padStart(2, "0") + ":00";
    const treatment = typeof body.treatment === "string" ? body.treatment.trim().slice(0, 500) : null;
    const transcript = typeof body.conversation_transcript === "string" ? body.conversation_transcript.trim().slice(-8000) : null;
    const inserted = await env.DB.prepare(
      "INSERT INTO appointments (doctor_id, patient_id, date, time, treatment, status, source, booking_channel, external_booking_id, whatsapp_transcript) VALUES (?, ?, ?, ?, ?, 'pending', 'website', 'whatsapp', ?, ?)"
    ).bind(doctorId, patientId, date, time, treatment || null, externalId, transcript).run();

    const appointmentId = inserted.meta.last_row_id;
    const driveSync = syncPatientToDrive(env, patientId);
    if (waitUntil) waitUntil(driveSync); else await driveSync;
    const push = notifyClinicStaff(env, {
      title: "New WhatsApp appointment request",
      body: "A WhatsApp appointment request is waiting for review in Clinic Desk.",
      tag: "appointment-request-" + appointmentId,
      url: "/admin/index.html"
    });
    if (waitUntil) waitUntil(push); else await push;

    return json({
      ok: true,
      duplicate: false,
      appointment: {
        id: appointmentId, patient_id: patientId, doctor_id: doctorId,
        date, time, status: "pending", booking_channel: "whatsapp"
      }
    }, 201);
  } catch (error) {
    const message = String(error?.message || "");
    if (message.includes("uq_active_slot") || message.includes("UNIQUE constraint failed")) {
      return json({ ok: false, code: "SLOT_TAKEN", error: "That time was just booked. Please choose another slot." }, 409);
    }
    console.error("[agent/booking] request failed:", message);
    return json({ ok: false, error: "Appointment request could not be processed." }, 500);
  }
}
