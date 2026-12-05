import type { APIRoute } from "astro";
import type { FormConfig } from "../../../../data/grand-table-forms";
import { forms } from "../../../../data/grand-table-forms";
import { validateSubmission } from "../../../../lib/gt/validate";
import { insertSubmission } from "../../../../lib/gt/db";
import { enterpriseFileKey, putFile } from "../../../../lib/gt/storage";
import { sendEmail } from "../../../../lib/gt/email";
import { confirmationEmail, adminNotificationEmail, type AdminFileInfo } from "../../../../lib/gt/templates";
import { formatDateTime } from "../../../../lib/gt/dates";
import { forwardGrandTableSubmission, forwardGrandTableSubmissionAwait, uploadPhotoToFlottHive, type TicketFields } from "../../../../lib/gt/flotthive";
import { ensureUniqueReference, generateReference } from "../../../../lib/gt/reference";

export const prerender = false;

// Attach PDFs up to 8 MB; larger ones are linked to the admin download instead.
const MAX_ATTACH_BYTES = 8 * 1024 * 1024;

const HONEYPOT_FIELD = "company_website_hp";

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function pickName(data: Record<string, string>): string | null {
  for (const key of ["contactName", "fullName", "companyName"]) {
    if (data[key]) return data[key];
  }
  return null;
}

export const POST: APIRoute = async ({ params, request, locals }) => {
  const formId = params.form;
  const form: FormConfig | undefined = formId ? (forms as Record<string, FormConfig>)[formId] : undefined;

  if (!form) {
    return jsonResponse({ ok: false, errors: { form: "Unknown form" } }, 404);
  }

  const formData = await request.formData();

  if (formData.get(HONEYPOT_FIELD)) {
    const fakeReference = form.id === "contact" ? undefined : generateReference();
    return jsonResponse({ ok: true, id: crypto.randomUUID(), ...(fakeReference ? { reference: fakeReference } : {}) }, 200);
  }

  const uploadsEnabled = Boolean(locals.runtime.env.GT_UPLOADS);
  const { errors, data, file, photo } = await validateSubmission(form, formData, { uploadsEnabled });

  if (Object.keys(errors).length > 0) {
    return jsonResponse({ ok: false, errors }, 400);
  }

  const env = locals.runtime.env;
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const name = pickName(data);

  delete data.reference; // never trust a client-posted reference
  let reference: string | undefined;
  if (form.id !== "contact") {
    reference = await ensureUniqueReference(env.GT_DB);
    data.reference = reference;
  }

  let fileKey: string | undefined;
  let fileName: string | undefined;
  let fileSize: number | undefined;

  if (file && env.GT_UPLOADS) {
    fileKey = enterpriseFileKey(id, file.name);
    await putFile(env.GT_UPLOADS, fileKey, file);
    fileName = file.name;
    fileSize = file.size;
  }

  await insertSubmission(env.GT_DB, {
    id,
    form: form.id,
    data,
    email: data.email,
    name: name ?? undefined,
    fileKey,
    fileName,
    fileSize,
    createdAt,
  });

  // If the guest attached a badge headshot, upload it to FlottHive first and carry the hosted URL in
  // `data.photoUrl` so it forwards with the entry and lands on the badge. Awaited (unlike the
  // fire-and-forget forward) because the URL must be in `data` before forwarding — but never fatal.
  if (photo && env.FLOTTHIVE_INGEST_URL && env.FLOTTHIVE_INGEST_SECRET) {
    const photoUrl = await uploadPhotoToFlottHive(env.FLOTTHIVE_INGEST_URL, env.FLOTTHIVE_INGEST_SECRET, photo);
    if (photoUrl) data.photoUrl = photoUrl;
  }

  const forwardParams = {
    env,
    ctx: locals.runtime.ctx,
    formKey: form.id,
    submissionId: id,
    data,
    createdAt,
    request,
  };

  // Send the guest confirmation and forward to FlottHive together so the response latency is the max
  // of the two, not the sum. For non-contact forms we await the forward to get the entry ticket back
  // and surface its QR on the success screen; contact stays fire-and-forget.
  const sendConfirmation = async (): Promise<void> => {
    if (!data.email) return;
    const { subject, html } = confirmationEmail(form, name ?? "", reference);
    await sendEmail(env, { to: data.email, subject, html });
  };

  let ticket: TicketFields = {};
  if (form.id === "contact") {
    forwardGrandTableSubmission(forwardParams);
    await sendConfirmation();
  } else {
    const [forwarded] = await Promise.all([forwardGrandTableSubmissionAwait(forwardParams), sendConfirmation()]);
    ticket = forwarded;
  }

  const adminRecipients = (env.ADMIN_NOTIFY_TO || "")
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);

  if (adminRecipients.length > 0) {
    try {
      const origin = new URL(request.url).origin;
      const adminUrl = `${origin}/grand-table/admin/${form.id}/${id}`;
      const hasFileField = form.fields.some((f) => f.type === "file");
      let fileInfo: AdminFileInfo = { state: "none" };
      const attachments = [];
      if (file && fileKey && fileName) {
        if (file.size <= MAX_ATTACH_BYTES) {
          attachments.push({ filename: fileName, contentType: "application/pdf", content: await file.arrayBuffer() });
          fileInfo = { state: "attached", name: fileName, size: file.size };
        } else {
          fileInfo = { state: "linked", name: fileName, size: file.size, url: `${origin}/grand-table/admin/file/${id}` };
        }
      } else if (hasFileField && !uploadsEnabled) {
        fileInfo = { state: "uploads-off" };
      }
      const { subject, html, text } = adminNotificationEmail(form, data, formatDateTime(createdAt), adminUrl, {
        file: fileInfo,
        isTest: env.GT_TEST_SUBJECTS === "true",
        reference,
      });
      await sendEmail(env, { to: adminRecipients, subject, html, text, replyTo: data.email, attachments });
    } catch (error) {
      console.error("admin notification email failed", error);
    }
  }

  const qrFields = ticket.ticketUrl
    ? { ticketUrl: ticket.ticketUrl, qrImageUrl: `${ticket.ticketUrl}/qr.png` }
    : {};

  return jsonResponse({ ok: true, id, ...(reference ? { reference } : {}), ...qrFields }, 200);
};
