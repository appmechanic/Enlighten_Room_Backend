// services/emailService.js
import nodemailer from "nodemailer";

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    // Gmail address jahan se emails jayengi
    user: process.env.NODEMAILER_EMAIL,
    // Gmail App Password (16-character code), NOT your normal password
    pass: process.env.NODEMAILER_PASSCODE,
  },
});

/**
 * Send welcome email to teacher with their login credentials
 */
export async function sendTeacherWelcomeEmail({ email, name, password }) {
  if (!email) {
    throw new Error("Recipient email is required");
  }

  const fromEmail =
    // agar tumne custom FROM_EMAIL set kiya hua hai to woh use hoga
    process.env.FROM_EMAIL ||
    // warna jo NODEMAILER_EMAIL hai usi se send hoga
    process.env.NODEMAILER_EMAIL ||
    '"EnlightenRoom" <no-reply@enlightenroom.com>';

  // Login URL base. Env override so dev/staging can point at a different
  // host. Prod default is the live customer-facing domain — the earlier
  // hard-coded enlightenmenthub.com was left over from an old staging
  // environment and sent recipients to a sign-in page whose auth DB
  // wasn't the same as production, so credentials failed even when
  // correctly copied. Password lookalike risk (lowercase `l` vs uppercase
  // `I`) is also handled by wrapping the password in a monospace span so
  // the recipient can tell them apart.
  const loginBase = (process.env.APP_BASE_URL || "https://enlightenroom.com").replace(/\/+$/, "");
  const loginUrl = `${loginBase}/login`;

  const mailOptions = {
    from: fromEmail,
    to: email,
    subject: "Your Teacher Account has been created",
    html: `
      <p>Hi ${name || "Teacher"},</p>
      <p>Your teacher account has been created on <strong>EnlightenRoom</strong>.</p>
      <p><strong>Login Email:</strong> ${email}<br/>
      <strong>Password:</strong> <span style="font-family: Menlo, Consolas, 'Courier New', monospace; letter-spacing: 0.5px;">${password}</span></p>
      <p>Please login and change your password after first login.</p>
      <p>Login here: <a href="${loginUrl}" target="_blank">${loginUrl}</a></p>
      <p>Best regards,<br/>EnlightenRoom Team</p>
    `,
  };

  const info = await transporter.sendMail(mailOptions);
  console.log("Sending welcome email to:", info.envelope.to[0]);

  return info; // optional, but useful if you want to log messageId etc.
}

/**
 * Send welcome email to a student with their login credentials. Shape
 * mirrors sendTeacherWelcomeEmail — same APP_BASE_URL env var, same
 * monospace password span (so "l vs I" / "0 vs O" is visible to the
 * recipient), same from-address resolution. Replaces the inline HTML
 * blocks previously written in bulkCreateStudents + createStudent.
 */
export async function sendStudentWelcomeEmail({
  email,
  firstName,
  userName,
  password,
}) {
  if (!email) {
    throw new Error("Recipient email is required");
  }

  const fromEmail =
    process.env.FROM_EMAIL ||
    process.env.NODEMAILER_EMAIL ||
    '"EnlightenRoom" <no-reply@enlightenroom.com>';

  const loginBase = (process.env.APP_BASE_URL || "https://enlightenroom.com").replace(/\/+$/, "");
  const loginUrl = `${loginBase}/login`;

  const mailOptions = {
    from: fromEmail,
    to: email,
    subject: "Your EnlightenRoom Student Account",
    html: `
      <p>Hi ${firstName || "Student"},</p>
      <p>Your student account has been created on <strong>EnlightenRoom</strong>.</p>
      <p>
        <strong>Email / Username:</strong> ${email}${userName ? ` (or <code>${userName}</code>)` : ""}<br/>
        <strong>Password:</strong> <span style="font-family: Menlo, Consolas, 'Courier New', monospace; letter-spacing: 0.5px;">${password}</span>
      </p>
      <p>Please login and change your password after first login.</p>
      <p>Login here: <a href="${loginUrl}" target="_blank">${loginUrl}</a></p>
      <p>Best regards,<br/>EnlightenRoom Team</p>
    `,
  };

  const info = await transporter.sendMail(mailOptions);
  console.log("Sending student welcome email to:", info.envelope.to[0]);
  return info;
}

/**
 * Send welcome email to a parent with their login credentials. Shape mirrors
 * the teacher/student helpers — same APP_BASE_URL login link, same monospace
 * password span, same from-address resolution. Replaces the inline HTML block
 * previously written in createParent.
 */
export async function sendParentWelcomeEmail({
  email,
  firstName,
  userName,
  password,
}) {
  if (!email) {
    throw new Error("Recipient email is required");
  }

  const fromEmail =
    process.env.FROM_EMAIL ||
    process.env.NODEMAILER_EMAIL ||
    '"EnlightenRoom" <no-reply@enlightenroom.com>';

  const loginBase = (process.env.APP_BASE_URL || "https://enlightenroom.com").replace(/\/+$/, "");
  const loginUrl = `${loginBase}/login`;

  const mailOptions = {
    from: fromEmail,
    to: email,
    subject: "Your EnlightenRoom Parent Account",
    html: `
      <p>Hi ${firstName || "Parent"},</p>
      <p>Your parent account has been created on <strong>EnlightenRoom</strong>.</p>
      <p>
        <strong>Email / Username:</strong> ${email}${userName ? ` (or <code>${userName}</code>)` : ""}<br/>
        <strong>Password:</strong> <span style="font-family: Menlo, Consolas, 'Courier New', monospace; letter-spacing: 0.5px;">${password}</span>
      </p>
      <p>Please login and change your password after first login.</p>
      <p>Login here: <a href="${loginUrl}" target="_blank">${loginUrl}</a></p>
      <p>Best regards,<br/>EnlightenRoom Team</p>
    `,
  };

  const info = await transporter.sendMail(mailOptions);
  console.log("Sending parent welcome email to:", info.envelope.to[0]);
  return info;
}

export default transporter;
