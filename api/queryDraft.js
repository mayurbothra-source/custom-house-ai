// ── QUERY RESPONSE AI DRAFTER ─────────────────────────────────────────────────
// Uses Gemini (free tier) to draft a formal customs query response letter
// using the filing's full audit trail: classification decisions, duty figures,
// notification/exemption claims, valuation breakdown, reference BEs, and
// document list. The prompt adapts to the query type (classification,
// valuation, documents, origin, or general).

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  try {
    const {
      filingRef, importer, iec, blAwbNumber, beNumber, beDate,
      classifications, dutyDetails, queryText,
      chaFirm, chaLicence, portOfDischarge,
      valuationBreakdown, referenceItems, documentList,
      countryOfOrigin, incoterm, vessel, invoiceSummary,
    } = req.body || {};

    const key = process.env.GOOGLE_AI_KEY;
    if (!key) return res.status(200).json({
      draft: null,
      error: "GOOGLE_AI_KEY not set."
    });

    if (!queryText && !classifications?.length) return res.status(200).json({
      draft: null,
      error: "Please upload the query notice or enter the query text, and ensure the filing has classification data."
    });

    // ── Build rich context blocks ────────────────────────────────────────────

    // Classification details with notification info
    const classBlock = (classifications || []).map((c, i) =>
      `Item ${i + 1}: "${c.description}"\n` +
      `  CTH: ${c.cth || "—"} (${c.headingDescription || ""})\n` +
      `  Reasoning: ${c.reasoning || "—"}\n` +
      `  Confidence: ${c.confidence || "—"}` +
      (c.notification ? `\n  Notification/Exemption: ${c.notification}` : "") +
      (c.dutySource ? `\n  Rate source: ${c.dutySource}` : "")
    ).join("\n\n");

    // Per-item duty breakdown
    const dutyBlock = (dutyDetails || []).length > 0
      ? dutyDetails.map((d, i) =>
          `Item ${i + 1}: AV ₹${d.av || "—"} | BCD ${d.bcdRate || "—"} = ₹${d.bcdAmt || "—"} | ` +
          `SWS ₹${d.swsAmt || "—"} | IGST ${d.igstRate || "—"} = ₹${d.igstAmt || "—"} | ` +
          `Total ₹${d.itemDuty || "—"}` +
          (d.waiverActive ? ` (Exemption: ${d.waiverNotif || "—"})` : "")
        ).join("\n")
      : "Duty figures not provided.";

    // Valuation breakdown
    const valBlock = valuationBreakdown
      ? `Invoice value: ${valuationBreakdown.currency || ""} ${valuationBreakdown.invoiceValue || "—"}\n` +
        `Incoterm: ${valuationBreakdown.incoterm || "—"}\n` +
        `Freight: ${valuationBreakdown.currency || ""} ${valuationBreakdown.freight || "0"}\n` +
        `Insurance: ${valuationBreakdown.currency || ""} ${valuationBreakdown.insurance || "0"}` +
        (valuationBreakdown.insuranceDefaulted ? " (default 1.125% per Rule 10(2))" : "") + "\n" +
        `Exchange rate: ₹${valuationBreakdown.exchangeRate || "—"} per ${valuationBreakdown.currency || "USD"}\n` +
        `Total assessable value: ₹${valuationBreakdown.totalAV || "—"}`
      : "";

    // Reference (previously assessed) BEs
    const refBlock = (referenceItems || []).length > 0
      ? "Previously assessed filings used as reference:\n" +
        referenceItems.map(r =>
          `  - "${r.description}" → CTH ${r.cth}` +
          (r.bcd ? ` (BCD ${r.bcd}, IGST ${r.igst})` : "") +
          (r.beNumber ? ` [BE ${r.beNumber}]` : "")
        ).join("\n")
      : "";

    // Documents on file
    const docBlock = (documentList || []).length > 0
      ? "Documents on record:\n" + documentList.map(d => `  - ${d}`).join("\n")
      : "";

    // ── Detect query type ────────────────────────────────────────────────────
    const qt = (queryText || "").toLowerCase();
    let queryType = "general";
    if (/classif|cth|heading|chapter|tariff|hsc|hs\s*code|ctsh|customs\s*tariff/i.test(qt)) {
      queryType = "classification";
    } else if (/valu|price|invoice|freight|insurance|assess|transaction|related\s*part|svb|special\s*valuation/i.test(qt)) {
      queryType = "valuation";
    } else if (/document|certif|licence|license|coo|certificate\s*of\s*origin|test\s*report|bl\b|bill\s*of\s*lading|packing|manifest/i.test(qt)) {
      queryType = "documents";
    } else if (/origin|country|fta|aifta|cepa|rcep|preferential|coo|made\s*in|manufactured/i.test(qt)) {
      queryType = "origin";
    }

    // ── Query-type-specific instructions ─────────────────────────────────────
    const typeInstructions = {
      classification: `This is a CLASSIFICATION query. The officer is questioning which CTH heading applies.
Your response must:
- Explain the nature and function of each questioned item in plain language
- Cite the specific Chapter, Heading and Sub-heading of the Indian Customs Tariff that applies
- If a previously assessed BE used the same classification, cite it as precedent
- Reference any relevant HSN Explanatory Notes, CBIC circulars, or tribunal rulings you know of
- If the declared HS code from the country of export differs from the Indian CTH, explain why (different tariff nomenclature levels, country-specific sub-headings)
- Address each item the officer questioned, one by one`,

      valuation: `This is a VALUATION query. The officer is questioning the declared value or duty computation.
Your response must:
- State the transaction value as declared on the invoice and the incoterm
- Explain how the assessable value was computed (invoice value + freight + insurance per Customs Valuation Rules)
- If insurance was defaulted at 1.125%, cite Rule 10(2) of CVR 2007
- Cite the exchange rate used and its CBIC notification number if available
- If the query concerns related-party transactions, state whether SVB reference is applicable
- Show the duty computation chain: BCD → SWS → AIDC → Health Cess → IGST
- Reference the applicable notification for each duty rate`,

      documents: `This is a DOCUMENTS query. The officer is asking for missing or additional documents.
Your response must:
- List all documents already filed or available (use the document list provided)
- For each missing document, explain whether it is being arranged or is not applicable and why
- If a Certificate of Origin is requested, state whether one was obtained and from which chamber
- If a test report is requested, explain what testing has been done or offer to provide it
- Be specific about document numbers, dates and issuing authorities where available`,

      origin: `This is a COUNTRY OF ORIGIN query. The officer is questioning the origin of goods, possibly for preferential duty.
Your response must:
- State the country of origin as declared
- If preferential duty is claimed under an FTA/CEPA (AIFTA, India-Japan CEPA, RCEP, etc.), cite the specific agreement and notification
- Reference the Certificate of Origin if one is on file
- Explain the manufacturing/substantial transformation that took place in the declared country of origin
- If no preferential rate is claimed, state that MFN rates have been applied`,

      general: `Analyse the query text and respond to the specific concern raised.
Your response must:
- Address every point the officer raised, one by one
- Use facts from the filing data provided — do not invent information
- If the query mentions specific items or CTH codes, address each one
- If duty or classification data is relevant, include it`,
    };

    // ── Assemble prompt ──────────────────────────────────────────────────────
    const querySection = queryText
      ? `\nThe specific query raised by Customs:\n"${queryText}"\n`
      : "\nNo specific query text provided — draft a general response defending the classification and valuation.\n";

    const prompt = `You are an experienced Indian Custom House Agent (CHA) drafting a formal written response to a query raised by the Indian Customs department on a Bill of Entry.

FILING DETAILS:
Filing reference: ${filingRef || "—"}
BE Number: ${beNumber || "—"} dated ${beDate || "—"}
Importer: ${importer || "—"} (IEC: ${iec || "—"})
BL/AWB: ${blAwbNumber || "—"}
Port: ${portOfDischarge || "—"}
Country of Origin: ${countryOfOrigin || "—"}
Vessel/Flight: ${vessel || "—"}
CHA Firm: ${chaFirm || "[CHA firm name]"}
CHA Licence: ${chaLicence || "[Licence No.]"}
${querySection}
QUERY TYPE DETECTED: ${queryType.toUpperCase()}
${typeInstructions[queryType]}

CLASSIFICATION DECISIONS ON RECORD:
${classBlock || "No classification data."}

DUTY COMPUTATION:
${dutyBlock}

${valBlock ? "VALUATION BREAKDOWN:\n" + valBlock + "\n" : ""}
${invoiceSummary ? "INVOICE SUMMARY:\n" + invoiceSummary + "\n" : ""}
${refBlock ? "\n" + refBlock + "\n" : ""}
${docBlock ? "\n" + docBlock + "\n" : ""}
DRAFT FORMAT REQUIREMENTS:
- Formal Indian government correspondence style
- Subject line: "Re: Query on BE No. ${beNumber || "[BE Number]"} dt. ${beDate || "[Date]"} — ${blAwbNumber || "[BL/AWB]"}"
- Address: "To,\nThe Assistant/Deputy Commissioner of Customs,\n${portOfDischarge || "[Port]"}"
- Opening: "Respected Sir/Madam,"
- Body: address every point in the query with facts from the filing data above
- For each item questioned, state: the goods description, the proposed CTH, the basis for classification, and the applicable duty rate with notification reference
- Cite the specific customs notification number for duty exemptions or concessions if available in the data
- If previously assessed BEs are available, cite them as supporting precedent
- Do not invent any facts, case laws, circular numbers, or notification numbers that are not present in the data above. If a fact is unknown, write "[to be verified]" or "[CHA to insert]"
- Conclude: "We trust the above is in order and request you to kindly accept the classification and valuation as declared. We remain available for any further clarification."
- Declaration: "I hereby declare that the information furnished above is true and correct to the best of my knowledge and belief."
- Signature block: "[CHA Name]\nCustoms Broker Licence No. ${chaLicence || "[Licence No.]"}\nFor ${chaFirm || "[CHA Firm]"}\nDate: [Date]"
- Keep the letter professional and under 600 words

Return only the letter text — no preamble, no explanation, no markdown fences.`;

    // ── Call Gemini with timeout ──────────────────────────────────────────────
    const startedAt = Date.now();
    const BUDGET_MS = 42000;
    const remaining = () => BUDGET_MS - (Date.now() - startedAt);

    const MODELS = (process.env.GEMINI_MODEL || "gemini-3.6-flash,gemini-2.5-flash,gemini-2.5-pro").split(",").map(s => s.trim());

    let draft = null;
    let lastError = "";
    for (const model of MODELS) {
      const limit = Math.min(30000, remaining() - 1000);
      if (limit < 3000) { lastError = "Request timed out before the AI could draft a response. Please try again."; break; }
      const t0 = Date.now();
      try {
        const r = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.3, maxOutputTokens: 2400 }
            }),
            signal: AbortSignal.timeout(limit),
          }
        );
        const body = await r.json().catch(() => ({}));
        console.log(JSON.stringify({ fn: "queryDraft", model, status: r.status, ms: Date.now() - t0, queryType }));
        if (r.status === 404) continue;
        if (r.status === 429) {
          lastError = "rate limit — Please wait 60 seconds and try again.";
          break;
        }
        if (r.status === 401 || r.status === 403) {
          lastError = `API key error (${r.status}). Check GOOGLE_AI_KEY in Vercel.`;
          break;
        }
        if (!r.ok) {
          lastError = `Gemini error ${r.status}: ${JSON.stringify(body).slice(0, 200)}`;
          break;
        }
        const text = body?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (text) { draft = text.trim(); break; }
      } catch (e) {
        const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
        console.log(JSON.stringify({ fn: "queryDraft", model, timedOut, ms: Date.now() - t0, queryType }));
        if (timedOut) {
          lastError = "The AI took too long to draft the response. Please try again.";
          break;
        }
        continue;
      }
    }

    if (!draft) return res.status(200).json({
      draft: null,
      error: lastError || "Gemini could not generate a draft. Please try again."
    });

    return res.status(200).json({ draft, queryType });

  } catch (err) {
    return res.status(200).json({ draft: null, error: `Server error: ${err.message}` });
  }
};
