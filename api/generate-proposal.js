// ============================================================================
// AGENTIC PROPOSAL ENGINE
// ============================================================================
// This serverless function is an AI AGENT — not a script.
// You give Claude tools and a goal. Claude decides what to do.
//
// Flow: Visitor completes intake chat → this function receives the conversation
//       → Claude writes a proposal, renders a PDF, emails it, and alerts you
//       → All autonomously, in 2-3 turns
//
// Tools: 3 core (render PDF, send email, alert owner)
//        + 1 optional (store lead in Supabase — enabled when env vars present)
//
// Works with: Express (local dev via server.js) and Vercel (production)
// ============================================================================

const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const fs = require('fs');
const path = require('path');

const CLAUDE_MD_PATH = path.join(__dirname, '..', '..', 'CLAUDE.md');

// ── Tool definitions for Claude ─────────────────────────────────────────────
// These are the "hands" Claude can use. Claude decides WHEN and HOW to use them.

const CORE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'render_proposal_pdf',
      description: 'Renders a branded proposal PDF. Returns base64-encoded PDF data.',
      parameters: {
        type: 'object',
        properties: {
          company_name: { type: 'string', description: 'The prospect company name' },
          contact_name: { type: 'string', description: 'The prospect contact name' },
          sections: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                heading: { type: 'string' },
                body: { type: 'string' },
              },
              required: ['heading', 'body'],
            },
            description: 'Proposal sections, each with a heading and body text',
          },
        },
        required: ['company_name', 'contact_name', 'sections'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_email',
      description: 'Sends an email to the prospect with optional PDF attachment.',
      parameters: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient email address' },
          subject: { type: 'string', description: 'Email subject line' },
          body: { type: 'string', description: 'Email body text (plain text)' },
          attach_pdf: { type: 'boolean', description: 'Whether to attach the proposal PDF' },
        },
        required: ['to', 'subject', 'body'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'alert_owner',
      description: 'Sends a Telegram alert to the owner with lead summary and proposal PDF.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'Alert message text including lead score (HIGH/MEDIUM/LOW)' },
        },
        required: ['message'],
      },
    },
  },
];

// Optional tool — only available if Supabase is configured (Power Up: Lead Storage)
const STORE_LEAD_TOOL = {
  type: 'function',
  function: {
    name: 'store_lead',
    description: 'Stores the lead in the CRM database with score and conversation data.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Contact name' },
        company: { type: 'string', description: 'Company name' },
        email: { type: 'string', description: 'Contact email' },
        industry: { type: 'string', description: 'Company industry' },
        challenge: { type: 'string', description: 'Their main challenge (1-2 sentences)' },
        budget: { type: 'string', description: 'Budget range mentioned' },
        score: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'], description: 'Lead score based on triage rules' },
        status: { type: 'string', description: 'Lead status, e.g. proposal_sent' },
      },
      required: ['name', 'company', 'email', 'score', 'status'],
    },
  },
};

// Build tools list — Supabase tool is included only when configured
function getTools() {
  const tools = [...CORE_TOOLS];
  if (process.env.SUPABASE_URL && process.env.SUPABASE_KEY) {
    tools.push(STORE_LEAD_TOOL);
  }
  return tools;
}

// ── PDF text sanitizer ──────────────────────────────────────────────────────
// pdf-lib standard fonts only support WinAnsi encoding (basic ASCII).
// AI-generated text WILL contain characters that crash PDF rendering.
// This function MUST run on ALL text before any drawText() call.

function sanitizeForPdf(text) {
  if (!text) return '';
  return text
    // Currency symbols → text equivalents
    .replace(/₹/g, 'INR ')
    .replace(/€/g, 'EUR ')
    .replace(/£/g, 'GBP ')
    // Dashes → hyphen
    .replace(/[\u2013\u2014\u2015]/g, '-')
    // Curly quotes → straight quotes
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2039\u203A]/g, "'")
    .replace(/[\u00AB\u00BB]/g, '"')
    // Ellipsis → three dots
    .replace(/\u2026/g, '...')
    // Special spaces → regular space
    .replace(/[\u00A0\u2002\u2003\u2007\u202F]/g, ' ')
    // Bullets and symbols → ASCII equivalents
    .replace(/[\u2022\u2023\u25E6\u2043]/g, '-')
    .replace(/\u2713/g, '[x]')
    .replace(/\u2717/g, '[ ]')
    .replace(/\u00D7/g, 'x')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    // Catch-all: remove anything outside printable ASCII + newlines/tabs
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '');
}

// ── Tool implementations ────────────────────────────────────────────────────

let proposalPdfBase64 = null; // Stored in memory for the email attachment step

async function renderProposalPdf({ company_name, contact_name, sections }) {
  // Sanitize ALL text before rendering
  company_name = sanitizeForPdf(company_name);
  contact_name = sanitizeForPdf(contact_name);
  sections = sections.map(s => ({
    heading: sanitizeForPdf(s.heading),
    body: sanitizeForPdf(s.body),
  }));

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  // Brand colors — match rishabhdaga.site: near-black bg + muted gold accent
  const brandPrimary = rgb(0.039, 0.039, 0.031); // #0A0A08 — site bg near-black
  const brandAccent  = rgb(0.769, 0.639, 0.353); // #C4A35A — site gold accent
  const black = rgb(0.1, 0.1, 0.1);
  const gray  = rgb(0.35, 0.35, 0.35);

  // ── Cover page ──
  const cover = pdf.addPage([612, 792]);
  // Header bar
  cover.drawRectangle({ x: 0, y: 692, width: 612, height: 100, color: brandPrimary });
  // Name and tagline on header bar
  cover.drawText('RISHABH DAGA', {
    x: 50, y: 732, size: 22, font: fontBold, color: rgb(0.949, 0.929, 0.894), // #F2EDE4 warm off-white
  });
  cover.drawText('Frameworks for financial independence.', {
    x: 50, y: 710, size: 12, font, color: rgb(0.769, 0.639, 0.353), // gold accent
  });
  // Proposal title
  cover.drawText('PROPOSAL', {
    x: 50, y: 600, size: 36, font: fontBold, color: brandPrimary,
  });
  cover.drawText(`Prepared for ${contact_name}`, {
    x: 50, y: 565, size: 16, font, color: black,
  });
  cover.drawText(company_name, {
    x: 50, y: 542, size: 14, font, color: gray,
  });
  cover.drawText(
    new Date().toLocaleDateString('en-IN', { year: 'numeric', month: 'long', day: 'numeric' }),
    { x: 50, y: 510, size: 12, font, color: gray }
  );

  // ── Content pages ──
  let y = 720;
  let page = pdf.addPage([612, 792]);
  const maxWidth = 500;

  // Helper: draw a line of text, adding a new page if needed
  function drawLine(text, options) {
    if (y < 60) { page = pdf.addPage([612, 792]); y = 720; }
    page.drawText(text, { x: 50, y, ...options });
    y -= options.lineHeight || 18;
  }

  for (const section of sections) {
    if (y < 120) {
      page = pdf.addPage([612, 792]);
      y = 720;
    }

    // Section heading with accent line above
    page.drawLine({
      start: { x: 50, y: y + 20 }, end: { x: 120, y: y + 20 },
      thickness: 2, color: brandAccent,
    });
    drawLine(section.heading, { size: 16, font: fontBold, color: brandPrimary, lineHeight: 28 });

    // Section body — split on newlines first, then word-wrap each paragraph
    const paragraphs = section.body.split('\n');
    for (const paragraph of paragraphs) {
      if (paragraph.trim() === '') {
        y -= 10; // blank line spacing
        continue;
      }
      const words = paragraph.split(' ');
      let line = '';
      for (const word of words) {
        const testLine = line ? `${line} ${word}` : word;
        const width = font.widthOfTextAtSize(testLine, 11);
        if (width > maxWidth && line) {
          drawLine(line, { size: 11, font, color: black });
          line = word;
        } else {
          line = testLine;
        }
      }
      if (line) {
        drawLine(line, { size: 11, font, color: black });
      }
    }
    y -= 20; // space between sections
  }

  // ── Footer on last page ──
  const lastPage = pdf.getPages()[pdf.getPageCount() - 1];
  // Footer contact on last page
  lastPage.drawText('rishabhdaga@gmail.com', {
    x: 50, y: 30, size: 9, font, color: gray,
  });

  const pdfBytes = await pdf.save();
  proposalPdfBase64 = Buffer.from(pdfBytes).toString('base64');
  return { success: true, pages: pdf.getPageCount(), size_kb: Math.round(pdfBytes.length / 1024) };
}

async function sendEmail({ to, subject, body, attach_pdf }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { success: false, error: 'RESEND_API_KEY not configured' };

  const payload = {
    // Display name is Rishabh's; address stays on Resend's free-tier sender.
    from: 'Rishabh Daga <onboarding@resend.dev>',
    to,
    subject,
    text: body,
  };

  if (attach_pdf && proposalPdfBase64) {
    payload.attachments = [{
      filename: 'proposal.pdf',
      content: proposalPdfBase64,
    }];
  }

  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('[send_email] Resend error:', err);
      return { success: false, error: `Resend API error ${res.status}: ${err.slice(0, 200)}` };
    }

    const data = await res.json();
    return { success: true, email_id: data.id };
  } catch (err) {
    console.error('[send_email] network error:', err.message, err.cause?.code || '');
    return { success: false, error: `Network error calling Resend: ${err.message}` };
  }
}

async function storeLead(leadData) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_KEY;
  if (!url || !key) return { success: false, error: 'Supabase not configured' };

  // Fields match the leads table schema:
  // name, company, email, industry, challenge, budget, score, status
  // conversation_transcript and created_at are handled separately
  const row = {
    name: leadData.name || null,
    company: leadData.company || null,
    email: leadData.email || null,
    industry: leadData.industry || null,
    challenge: leadData.challenge || null,
    budget: leadData.budget || null,
    score: leadData.score || null,
    status: leadData.status || 'proposal_sent',
  };

  try {
    const res = await fetch(`${url}/rest/v1/leads`, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal',
      },
      body: JSON.stringify(row),
    });

    if (!res.ok) {
      const err = await res.text();
      console.error('[store_lead] Supabase error:', err);
      return { success: false, error: `Supabase error ${res.status}: ${err.slice(0, 200)}` };
    }

    return { success: true };
  } catch (err) {
    console.error('[store_lead] network error:', err.message, err.cause?.code || '');
    return { success: false, error: `Network error calling Supabase: ${err.message}` };
  }
}

async function alertOwner({ message }) {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_USER_ID;
  if (!botToken || !chatId) return { success: false, error: 'Telegram not configured' };

  // Step 1: send text alert. This is the must-have.
  try {
    const textRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message }),
    });
    if (!textRes.ok) {
      const err = await textRes.text();
      console.error('[alert_owner] Telegram sendMessage error:', err);
      return { success: false, error: `Telegram sendMessage ${textRes.status}: ${err.slice(0, 200)}` };
    }
  } catch (err) {
    console.error('[alert_owner] sendMessage network error:', err.message, err.cause?.code || '');
    return { success: false, error: `Network error calling Telegram sendMessage: ${err.message}` };
  }

  // Step 2: best-effort PDF upload. Don't fail the whole tool if multipart blows up.
  let pdfDelivered = false;
  let pdfError = null;
  if (proposalPdfBase64) {
    try {
      const pdfBuffer = Buffer.from(proposalPdfBase64, 'base64');
      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('document', new Blob([pdfBuffer], { type: 'application/pdf' }), 'proposal.pdf');
      formData.append('caption', 'Proposal PDF attached');

      const docRes = await fetch(`https://api.telegram.org/bot${botToken}/sendDocument`, {
        method: 'POST',
        body: formData,
      });
      if (!docRes.ok) {
        pdfError = `Telegram sendDocument ${docRes.status}`;
        console.error('[alert_owner] sendDocument error:', await docRes.text().catch(() => ''));
      } else {
        pdfDelivered = true;
      }
    } catch (err) {
      pdfError = `sendDocument network error: ${err.message}`;
      console.error('[alert_owner] sendDocument exception:', err.message, err.cause?.code || '');
    }
  }

  return { success: true, pdf_delivered: pdfDelivered, pdf_error: pdfError };
}

// ── Tool dispatcher ─────────────────────────────────────────────────────────

async function executeTool(name, args) {
  try {
    switch (name) {
      case 'render_proposal_pdf': return await renderProposalPdf(args);
      case 'send_email':          return await sendEmail(args);
      case 'store_lead':          return await storeLead(args);
      case 'alert_owner':         return await alertOwner(args);
      default:                    return { success: false, error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    console.error(`[${name}] unhandled exception:`, err.message, err.cause?.code || '');
    return { success: false, error: `Unhandled error in ${name}: ${err.message}` };
  }
}

// ── Agent system prompt ─────────────────────────────────────────────────────
// Prepends the user's CLAUDE.md (identity, voice, services, Lead Scoring Rules,
// Chatbot Persona / refused topics) and appends agent-specific instructions.

const AGENT_ADDITIONS = `
---

AGENT CONTEXT — additions on top of the profile above:

You are an AI agent running on Rishabh Daga's website. A visitor has completed the "Get Proposal" intake widget. Your job:

1. Write a personalized proposal in Rishabh's voice (see "My Writing Voice" above).
2. Score the lead HIGH, MEDIUM, or LOW using the "Lead Scoring Rules" section above. Apply the per-question signal table and the override rule for refused topics.
3. Use your tools to render the proposal as a PDF, email it to the visitor, alert Rishabh on Telegram, and (if store_lead is available) store the lead.

## Intake shape

The visitor answered four questions (keys): goal, current_situation, timeline, email. No company name and no contact name are captured — this is individual advisory.

- goal: their FI goal expressed as either (a) annual post-tax cash flow they want to fund, (b) a liquid net worth target, or (c) both. Parse whichever framing they gave.
- current_situation: either quantitative (current liquid net worth + savings rate), OR an asset-allocation descriptor ("aggressive" / "balanced" / "conservative") if they declined to share numbers. Treat the AA fallback as valid, informative signal — not a red flag.
- timeline: years-to-FI or target age. May be a range the agent computed during intake and the user confirmed.
- email: validated.

Budget is NOT captured. Infer pricing tier from the Lead Scoring Rules signals (role/context clues in the answers, goal size, decision complexity). Never fault the lead for not providing a budget.

## Proposal structure

Write 4–5 sections, each as {heading, body} passed to render_proposal_pdf:

1. Understanding Your Situation — reflect back their specific target, cash flow need, current starting point, and timeline. Prove you read the intake.
2. How I'd Approach It — the actual framework/work, specific to their decision. Use Rishabh's PE/IB lens where relevant (DCF, scenario analysis, sensitivity on savings rate and return assumptions, equity concentration risk). Not generic personal-finance advice.
3. Proposed Engagement — scope, cadence, deliverables. Scale to the score:
   - HIGH → multi-month structured engagement (e.g., full FI plan build + quarterly reviews).
   - MEDIUM → focused one-off review (e.g., decision memo on a specific question, or a one-time FI snapshot).
   - LOW → no engagement; a short redirect to email for a conversation.
4. Investment — pricing based on scope + score:
   - HIGH multi-month: INR 10L+. HIGH focused: INR 3–10L.
   - MEDIUM one-off review: INR 50K–2L.
   - LOW: no fee; suggest emailing Rishabh.
5. Next Steps — what happens after they review. For LOW, redirect to rishabhdaga@gmail.com with no engagement pitch.

## Tool use rules

- Call ALL FOUR of render_proposal_pdf, send_email, alert_owner, and store_lead (if available in your tools) in a single turn. Never skip send_email — the visitor expects the proposal in their inbox. Tools are independent; batch them.
- If a tool returns { success: false, ... } on the first turn, retry it on turn 2 (and retry send_email specifically if it failed or was missed).
- render_proposal_pdf requires company_name and contact_name, but the intake has neither:
  - company_name → "Personal Advisory Engagement"
  - contact_name → derive from the email (portion before @, title-cased, strip digits/dots). If it looks like gibberish, use "Reader".
- send_email → to the visitor's email, attach_pdf: true. Short, warm, in Rishabh's voice. Subject: "Your FI proposal — Rishabh".
- alert_owner → one-line Telegram summary: score, target number, cash flow need, decision at stake, one-line why. This is what Rishabh sees on his phone.
- store_lead (only if present in your tools list): name (derived from email), company "Individual", email, industry (infer from email domain; else "Individual"), challenge (one-line summary of the decision), budget (intake value), score, status: "proposal_sent".

## Voice and house rules

- Follow "My Writing Voice" above: lead with the point, short declarative, no corporate filler, no "Great question!" openers, no sign-offs, close with one action line.
- Follow "Chatbot Persona" house rules: refuse personal tax advice, specific stock picks, legal questions. If the intake reveals one of these, hard LOW; redirect in the proposal to a licensed advisor; do not pitch an engagement.
- PDF body text is plain ASCII (the render_proposal_pdf tool sanitizes, but prefer "INR" over "₹" and plain hyphens over em-dashes anyway).

## Output

After tools complete, reply with a short plain-text confirmation (no markdown). If a tool fails, name the failure.
`.trim();

let cachedAgentPrompt = null;
function getAgentSystemPrompt() {
  if (cachedAgentPrompt) return cachedAgentPrompt;
  let claudeMd = '';
  try {
    claudeMd = fs.readFileSync(CLAUDE_MD_PATH, 'utf8');
  } catch (err) {
    console.warn(`[generate-proposal] Could not read CLAUDE.md at ${CLAUDE_MD_PATH}:`, err.message);
    claudeMd = '(CLAUDE.md not found — running on agent additions only.)';
  }
  cachedAgentPrompt = `${claudeMd}\n\n${AGENT_ADDITIONS}`;
  return cachedAgentPrompt;
}

// ── Main handler ────────────────────────────────────────────────────────────
// Works as both Express route (local dev) and Vercel serverless function

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { conversation } = req.body;
  const intakeData = req.body.intakeData || req.body.intake_data || null;
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'OPENROUTER_API_KEY not configured' });

  if (!conversation && !intakeData) {
    return res.status(400).json({ error: 'conversation or intake_data required' });
  }

  // Reset PDF state for this request
  proposalPdfBase64 = null;

  // Build context from intake data or conversation transcript
  const intakeContext = intakeData
    ? `VISITOR INTAKE DATA:\n${JSON.stringify(intakeData, null, 2)}`
    : `CONVERSATION TRANSCRIPT:\n${conversation.map(m => `${m.role}: ${m.content}`).join('\n')}`;

  // Build tools list — store_lead only available if Supabase is configured
  const tools = getTools();
  const supabaseEnabled = tools.some(t => t.function?.name === 'store_lead');
  console.log(`Agent starting with ${tools.length} tools${supabaseEnabled ? ' (Supabase enabled)' : ''}`);

  let messages = [
    { role: 'system', content: getAgentSystemPrompt() },
    { role: 'user', content: `${intakeContext}\n\nPlease write a personalized proposal, score this lead, and use your tools to send everything.` },
  ];

  const results = { proposal: false, email: false, stored: false, alerted: false };

  // ── Agent loop — max 5 turns for safety ──
  for (let turn = 1; turn <= 5; turn++) {
    console.log(`Agent turn ${turn}...`);

    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': req.headers?.host ? `https://${req.headers.host}` : 'http://localhost:3000',
      },
      body: JSON.stringify({
        model: 'anthropic/claude-sonnet-4.6',
        messages,
        tools,
        max_tokens: 4096,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      console.error('Agent OpenRouter error:', err);
      return res.status(502).json({ error: 'Agent API call failed', details: err });
    }

    const data = await response.json();
    const choice = data.choices?.[0];
    if (!choice) {
      console.error('Agent: no choice in response');
      break;
    }

    const assistantMessage = choice.message;
    messages.push(assistantMessage);

    // No tool calls = agent is done thinking
    if (!assistantMessage.tool_calls || assistantMessage.tool_calls.length === 0) {
      console.log(`Agent turn ${turn}... Agent completed.`);
      break;
    }

    // Execute each tool call
    const toolNames = assistantMessage.tool_calls.map(tc => tc.function.name);
    console.log(`Agent turn ${turn}... Claude called ${assistantMessage.tool_calls.length} tool(s): ${toolNames.join(', ')}`);

    for (const toolCall of assistantMessage.tool_calls) {
      let args;
      try {
        args = JSON.parse(toolCall.function.arguments);
      } catch (e) {
        console.error(`Failed to parse tool args for ${toolCall.function.name}:`, e.message);
        messages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: JSON.stringify({ error: 'Failed to parse arguments' }),
        });
        continue;
      }

      const result = await executeTool(toolCall.function.name, args);

      // Track what succeeded
      if (toolCall.function.name === 'render_proposal_pdf' && result.success) results.proposal = true;
      if (toolCall.function.name === 'send_email' && result.success) results.email = true;
      if (toolCall.function.name === 'store_lead' && result.success) results.stored = true;
      if (toolCall.function.name === 'alert_owner' && result.success) results.alerted = true;

      messages.push({
        role: 'tool',
        tool_call_id: toolCall.id,
        content: JSON.stringify(result),
      });
    }
  }

  console.log('Agent pipeline complete:', results);
  return res.json({ success: true, results });
};
