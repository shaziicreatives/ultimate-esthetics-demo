import { getAdminSession } from "../../_shared/admin-session.js";
import { notifyClinicStaff } from "../../_shared/web-push.js";
import { syncPatientToDrive } from "../../_shared/google-drive-sync.js";

async function notifyCrmDecision(env, appointmentId, status) {
    const token = String(env.CRM_DECISION_WEBHOOK_TOKEN || "").trim();
    const url = String(env.CRM_DECISION_WEBHOOK_URL || "https://shazii-crm-preview.shaziicreatives.workers.dev/api/integrations/ultimate-esthetics/decision").trim();
    if (token.length < 32) return { sent: false, error: "CRM decision webhook token is not configured." };
    try {
        const response = await fetch(url, {
            method: "POST",
            headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({
                clinic_appointment_id: String(appointmentId),
                status,
                ...(await env.DB.prepare("SELECT external_booking_id, date, time FROM appointments WHERE id = ?").bind(appointmentId).first().catch(() => null))
            }),
            signal: AbortSignal.timeout(10000)
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok || data.ok !== true) {
            return { sent: false, error: String(data.error || "CRM WhatsApp notification failed.").slice(0, 240) };
        }
        return { sent: true, already_sent: data.already_sent === true };
    } catch (error) {
        return { sent: false, error: String(error?.message || "CRM notification unavailable.").slice(0, 240) };
    }
}
export async function onRequestGet(context) {
    try {
        const { env, request } = context;
        const session = await getAdminSession(request, env);
        if (!session) {
            return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
        }

        const url = new URL(request.url);
        const patientId = Number(url.searchParams.get("patient_id") || 0);
        if (url.searchParams.has("patient_id") && (!Number.isSafeInteger(patientId) || patientId < 1)) {
            return new Response(JSON.stringify({ error: "Invalid patient ID" }), { status: 400, headers: { "Content-Type": "application/json" } });
        }
        let query = `
            SELECT a.*, p.name as patient_name, p.phone as patient_phone, d.name as doctor_name,
                   dt.token AS daily_token, dt.clinic_date AS token_date
            FROM appointments a
            JOIN patients p ON a.patient_id = p.id
            JOIN doctors d ON a.doctor_id = d.id
            LEFT JOIN appointment_daily_tokens dt ON dt.appointment_id = a.id
        `;
        const conditions = [], bindings = [];
        if (session.role === 'doctor') { conditions.push("a.doctor_id = ?"); bindings.push(session.doctor_id); }
        if (patientId) { conditions.push("a.patient_id = ?"); bindings.push(patientId); }
        if (conditions.length) query += " WHERE " + conditions.join(" AND ");
        query += patientId ? " ORDER BY a.date DESC, a.time DESC" : " ORDER BY a.date DESC, a.time DESC LIMIT 1000";
        const { results } = await env.DB.prepare(query).bind(...bindings).all();

        return new Response(JSON.stringify({ appointments: results }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
        });
    } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
}

export async function onRequestPatch(context) {
    try {
        const { env, request } = context;
        const session = await getAdminSession(request, env);
        if (!session || session.role === 'doctor') {
            return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
        }

        const { id, status, check_in, date, time, doctor_id } = await request.json();
        if (id && typeof check_in === 'boolean') {
            const beforeCheck = await env.DB.prepare("SELECT id,status FROM appointments WHERE id=?").bind(id).first();
            if (!beforeCheck) return new Response(JSON.stringify({error:"Appointment not found"}),{status:404,headers:{"Content-Type":"application/json"}});
            if (beforeCheck.status !== 'confirmed') return new Response(JSON.stringify({error:"Only confirmed appointments can be checked in."}),{status:409,headers:{"Content-Type":"application/json"}});
            if (check_in) {
                const existingToken = await env.DB.prepare("SELECT token FROM appointment_daily_tokens WHERE appointment_id=?").bind(id).first();
                if (!existingToken) {
                    const clinicDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
                    const counter = await env.DB.prepare("INSERT INTO daily_token_counters(clinic_date,last_number) VALUES(?,1) ON CONFLICT(clinic_date) DO UPDATE SET last_number=last_number+1 RETURNING last_number").bind(clinicDate).first();
                    await env.DB.prepare("INSERT INTO appointment_daily_tokens(appointment_id,clinic_date,token) VALUES(?,?,?)").bind(id, clinicDate, Number(counter.last_number)).run();
                }
            }
            await env.DB.prepare("UPDATE appointments SET checked_in_at = " + (check_in ? "CURRENT_TIMESTAMP" : "NULL") + ", updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(id).run();
            await env.DB.prepare("INSERT INTO activity_log(user_id,username,action,entity,entity_id,details,ip) VALUES(?,?,'patient_checkin','appointment',?,?,?)").bind(session.user_id,session.username,id,check_in?'Checked in':'Check-in undone',request.headers.get('CF-Connecting-IP')||'').run();
            const driveSync=syncPatientToDrive(env,beforeCheck.patient_id);
            if(context.waitUntil)context.waitUntil(driveSync);else await driveSync;
            if(check_in){
                const push=notifyClinicStaff(env,{title:"Patient checked in",body:"A patient has arrived. Open Clinic Desk to prepare the visit and invoice.",tag:"patient-checkin-"+id,url:"/admin/index.html"});
                if(context.waitUntil)context.waitUntil(push);else await push;
            }
            return new Response(JSON.stringify({success:true,checked_in:check_in}),{headers:{"Content-Type":"application/json"}});
        }
        if (id && (date !== undefined || time !== undefined || (doctor_id !== undefined && status === undefined))) {
            if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
                typeof time !== "string" || !/^(1[1-9]):00$/.test(time)) {
                return new Response(JSON.stringify({ error: "Choose a valid future date and a clinic time between 11:00 AM and 07:00 PM." }), { status: 400, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
            }
            const dateCheck = new Date(date + "T00:00:00Z");
            const scheduled = new Date(date + "T" + time + ":00+05:00");
            if (!Number.isFinite(dateCheck.getTime()) || dateCheck.toISOString().slice(0, 10) !== date || !Number.isFinite(scheduled.getTime()) || scheduled.getTime() <= Date.now()) {
                return new Response(JSON.stringify({ error: "The new appointment time must be in the future." }), { status: 400, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
            }
            const beforeMove = await env.DB.prepare("SELECT status, patient_id, doctor_id FROM appointments WHERE id = ?").bind(id).first();
            if (!beforeMove) return new Response(JSON.stringify({ error: "Appointment not found." }), { status: 404, headers: { "Content-Type": "application/json" } });
            if (!["pending", "confirmed"].includes(beforeMove.status)) {
                return new Response(JSON.stringify({ error: "Only pending or confirmed appointments can be rescheduled." }), { status: 409, headers: { "Content-Type": "application/json" } });
            }
            const targetDoctorId = doctor_id === undefined ? Number(beforeMove.doctor_id) : Number(doctor_id);
            if (!Number.isSafeInteger(targetDoctorId) || targetDoctorId < 1) {
                return new Response(JSON.stringify({ error: "Select a valid doctor." }), { status: 400, headers: { "Content-Type": "application/json" } });
            }
            const activeDoctor = await env.DB.prepare("SELECT id FROM doctors WHERE id = ? AND is_active = 1").bind(targetDoctorId).first();
            if (!activeDoctor && targetDoctorId !== Number(beforeMove.doctor_id)) return new Response(JSON.stringify({ error: "Selected doctor is not available." }), { status: 409, headers: { "Content-Type": "application/json" } });
            await env.DB.prepare(
                "UPDATE appointments SET doctor_id = ?, date = ?, time = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
            ).bind(targetDoctorId, date, time, id).run();
            const driveSync = syncPatientToDrive(env, beforeMove.patient_id);
            if (context.waitUntil) context.waitUntil(driveSync); else await driveSync;
            await env.DB.prepare(
                "INSERT INTO activity_log (user_id, username, action, entity, entity_id, details, ip) VALUES (?, ?, 'appointment_rescheduled', 'appointment', ?, ?, ?)"
            ).bind(session.user_id, session.username, id, "Rescheduled to " + date + " " + time, request.headers.get("CF-Connecting-IP") || "").run();
            const push = notifyClinicStaff(env, {
                title: "Appointment rescheduled",
                body: "An appointment was moved in Clinic Desk.",
                tag: "appointment-rescheduled-" + id,
                url: "/admin/index.html"
            });
            if (context.waitUntil) context.waitUntil(push); else await push;
            return new Response(JSON.stringify({ success: true, id, date, time, doctor_id: targetDoctorId }), {
                headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
            });
        }

        const validStatuses = ['pending', 'confirmed', 'done', 'cancelled', 'rejected', 'no_show'];
        if (!id || !validStatuses.includes(status)) {
            return new Response(JSON.stringify({ error: "Invalid parameters" }), { status: 400, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
        }

        const before = await env.DB.prepare("SELECT status, patient_id, doctor_id, date, time FROM appointments WHERE id = ?").bind(id).first();
        if (!before) return new Response(JSON.stringify({ error: "Appointment not found" }), { status: 404, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

        if (status === "pending" && before.status === "rejected") {
            const scheduled = new Date(before.date + "T" + String(before.time).slice(0,5) + ":00+05:00");
            if (!Number.isFinite(scheduled.getTime()) || scheduled.getTime() <= Date.now()) {
                return new Response(JSON.stringify({ error: "This appointment time has passed. Rejected appointments can only be moved back before their scheduled time." }), { status: 409, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
            }
        }
        // A doctor can be chosen in the same step as accepting.
        const doctorId = doctor_id === undefined ? Number(before.doctor_id) : Number(doctor_id);
        if (doctor_id !== undefined || status === "confirmed" || status === "done") {
            const doctor = await env.DB.prepare("SELECT id FROM doctors WHERE id = ? AND is_active = 1").bind(doctorId).first();
            const unassigned = doctor ? null : await env.DB.prepare("SELECT id FROM doctors WHERE id = ? AND name = 'Doctor not assigned'").bind(doctorId).first();
            if (unassigned || (doctor_id !== undefined && !doctor)) {
                return new Response(JSON.stringify({ error: "Select a doctor first, then accept." }), { status: 409, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
            }
        }
        const updated = await env.DB.prepare(
            "UPDATE appointments SET status = ?, doctor_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        ).bind(status, doctorId, id).run();
        // Appointment status is part of the patient's Drive record.
        const driveSync = syncPatientToDrive(env, before.patient_id);
        if (context.waitUntil) context.waitUntil(driveSync); else await driveSync;
        await env.DB.prepare(
            "INSERT INTO activity_log (user_id, username, action, entity, entity_id, details, ip) VALUES (?, ?, ?, 'appointment', ?, ?, ?)"
        ).bind(session.user_id, session.username, "appointment_status", id, before.status + " -> " + status, request.headers.get("CF-Connecting-IP") || "").run();
        if(before.status!==status){
            const messages={confirmed:["Appointment confirmed","An appointment has been confirmed in Clinic Desk."],cancelled:["Appointment cancelled","An appointment was cancelled."],rejected:["Appointment declined","An appointment request was declined."],no_show:["Patient marked no-show","An appointment was marked as no-show."],pending:["Appointment needs review","An appointment is waiting for review."],done:["Appointment completed","An appointment was marked complete."]};
            const [title,body]=messages[status]||["Appointment updated","An appointment status was updated."];
            const push=notifyClinicStaff(env,{title,body,tag:"appointment-status-"+id+"-"+status,url:"/admin/index.html"});
            if(context.waitUntil)context.waitUntil(push);else await push;
        }

        let whatsappNotification = null;
        if (status === "confirmed" || status === "rejected") {
            whatsappNotification = await notifyCrmDecision(env, id, status);
        }

        return new Response(JSON.stringify({
            success: true,
            changes: updated.meta?.changes || 0,
            whatsapp_notification: whatsappNotification
        }), {
            headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
        });
    } catch (err) {
        const message = String(err?.message || "");
        if (message.includes("UNIQUE constraint failed") || message.includes("uq_active_slot")) {
            return new Response(JSON.stringify({
                error: "This doctor is already booked at that date and time. Select another time before restoring the appointment.",
                code: "SLOT_TAKEN"
            }), { status: 409, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
        }
        return new Response(JSON.stringify({ error: "Unable to update the appointment. Please try again." }), { status: 500, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
}
