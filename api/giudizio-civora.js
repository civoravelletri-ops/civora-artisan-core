import { GoogleAuth } from 'google-auth-library';

let googleAuthClient = null;

async function getGoogleAuth() {
    const rawCreds = process.env.GOOGLE_CREDENTIALS;
    if (!rawCreds) throw new Error("GOOGLE_CREDENTIALS mancante nelle variabili d'ambiente di Vercel");

    const credentials = typeof rawCreds === 'string' && rawCreds.trim().startsWith('{')
        ? JSON.parse(rawCreds)
        : JSON.parse(Buffer.from(rawCreds, 'base64').toString('utf8'));

    if (!googleAuthClient) {
        googleAuthClient = new GoogleAuth({
            credentials,
            scopes: ['https://www.googleapis.com/auth/cloud-platform']
        });
    }
    const client = await googleAuthClient.getClient();
    const token = (await client.getAccessToken()).token;
    return { token, projectId: credentials.project_id };
}

async function imageToGeminiPart(urlOrBase64) {
    if (!urlOrBase64 || typeof urlOrBase64 !== 'string') return null;

    if (urlOrBase64.startsWith('data:image/')) {
        const match = urlOrBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
        if (match) {
            return { inlineData: { mimeType: match[1], data: match[2] } };
        }
    }

    if (urlOrBase64.startsWith('http://') || urlOrBase64.startsWith('https://')) {
            let host = '';
            try {
                host = new URL(urlOrBase64).hostname.toLowerCase();
            } catch (e) {
                return null;
            }
            if (
                host === 'localhost' ||
                host.startsWith('127.') ||
                host.startsWith('10.') ||
                host.startsWith('192.168.') ||
                host.startsWith('169.254.') ||
                /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
                host === '::1' ||
                host.endsWith('.local')
            ) {
                return null;
            }
            const imgRes = await fetch(urlOrBase64, { signal: AbortSignal.timeout(12000) });
        if (!imgRes.ok) throw new Error(`Errore download immagine (${imgRes.status})`);
        const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
        const mimeType = contentType.split(';')[0].trim();
        const arrayBuf = await imgRes.arrayBuffer();
        return {
            inlineData: {
                mimeType: mimeType,
                data: Buffer.from(arrayBuf).toString('base64')
            }
        };
    }
    return null;
}

async function callGeminiVertex({ systemPrompt, messages = [], imageUrls = [], temperature = 0.4, maxTokens = 1500, expectJson = false, useGoogleSearch = false, retryAttempt = 0 }) {
    const { token, projectId } = await getGoogleAuth();
    const location = 'us-central1';
    const modelId = 'gemini-3.5-flash-lite';
    const url = `https://aiplatform.googleapis.com/v1/projects/${projectId}/locations/${location}/publishers/google/models/${modelId}:generateContent`;

    const contents = [];
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const parts = [{ text: msg.content || '' }];

        if (i === messages.length - 1 && msg.role !== 'assistant' && imageUrls.length > 0) {
            for (const imgUrl of imageUrls) {
                try {
                    const imgPart = await imageToGeminiPart(imgUrl);
                    if (imgPart) parts.push(imgPart);
                } catch (e) {
                    console.warn('[Gemini Giudizio] Immagine saltata:', e.message);
                }
            }
        }

        contents.push({
            role: msg.role === 'assistant' ? 'model' : 'user',
            parts: parts
        });
    }

    const generationConfig = {
        temperature: temperature,
        maxOutputTokens: maxTokens
    };
    if (expectJson && !useGoogleSearch) {
        generationConfig.responseMimeType = 'application/json';
    }

    const payload = {
        contents: contents,
        generationConfig: generationConfig,
        safetySettings: [
            { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
            { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' },
            { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
            { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' }
        ]
    };

    if (useGoogleSearch) {
        payload.tools = [{ googleSearch: {} }];
    }

    if (systemPrompt) {
        payload.systemInstruction = { parts: [{ text: systemPrompt }] };
    }

    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
    });

    if (res.status === 429 && retryAttempt < 2) {
        console.warn(`[Gemini 429 Auto-Retry] Attendo 2s e riprovo (Tentativo ${retryAttempt + 1})...`);
        await new Promise(resolve => setTimeout(resolve, 2000));
        return callGeminiVertex({ systemPrompt, messages, imageUrls, temperature, maxTokens, expectJson, useGoogleSearch, retryAttempt: retryAttempt + 1 });
    }

    if (!res.ok) {
        const details = await res.text();
        if (useGoogleSearch) {
            console.warn('[Gemini Search Fallback] Google Search non supportato o fallito, riprovo senza ricerca web:', details);
            return callGeminiVertex({ systemPrompt, messages, imageUrls, temperature, maxTokens, expectJson, useGoogleSearch: false, retryAttempt: 0 });
        }
        throw new Error(`Gemini API Error (${res.status}): ${details}`);
    }

    const data = await res.json();
    return (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
}

const ALLOWED_ORIGINS = [
    'https://localmente-v3-core.web.app',
    'https://localmente-v3-core.firebaseapp.com',
    'https://localmente-site.web.app',
    'https://localmente-site.firebaseapp.com',
    'https://www.civora.it',
    'https://civora.it'
];

export default async function handler(req, res) {
    const origin = req.headers.origin;
    if (ALLOWED_ORIGINS.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
    } else if (req.headers.host && (req.headers.host.includes('localhost') || req.headers.host.includes('127.0.0.1'))) {
        res.setHeader('Access-Control-Allow-Origin', origin || '*');
    }
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
    res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version, Authorization');

    if (req.method === 'OPTIONS') {
        res.status(200).end();
        return;
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    try {
        const payload = req.body;
        const action = payload.action || 'giudizio';

        // =====================================================================================
        // AZIONE 1: ANALISI AI OGGETTIVA CON STELLINE (PRODOTTI, RICAMBI E SERVIZI)
        // =====================================================================================
        if (action === 'giudizio') {
            const d = payload;
            const isRicambio = Boolean(d.isRicambio || d.productType === 'ricambio' || d.itemType === 'ricambio');
            const isService = Boolean(d.isService || d.itemType === 'service');
            const itemKind = isService ? 'SERVIZIO' : (isRicambio ? 'RICAMBIO' : 'PRODOTTO');

            const imagesToAnalyze = Array.isArray(d.allImages) && d.allImages.length > 0
                ? d.allImages.slice(0, 3)
                : (d.imageUrl ? [d.imageUrl] : []);

            const formatSpecsList = (arr) => {
                if (!Array.isArray(arr) || arr.length === 0) return '';
                return arr
                    .filter(s => s && s.label && s.value)
                    .map(s => `${s.label}: ${s.value}`)
                    .join(' | ');
            };

            const specsLine = [formatSpecsList(d.cardSpecs), formatSpecsList(d.advancedSpecs)].filter(Boolean).join(' | ');
            const compatModels = Array.isArray(d.compatibleModels)
                ? d.compatibleModels.join(', ')
                : (d.compatibleModels || '');

            const promptSystem = `Sei un analista tecnico neutro e indipendente per Civora.
Non sei un venditore e non ti interessa spingere il cliente a comprare o scoraggiarlo: il tuo unico compito è dire la VERITÀ oggettiva su ciò che il negoziante sta pubblicando (${itemKind}), in italiano chiaro, semplice e naturale.

REGOLE FONDAMENTALI:
1. VOTO A STELLINE ("rating" da 1.0 a 5.0, es. 4.3):
   - Valuta in modo reale ed equilibrato la qualità tecnica, i materiali, la chiarezza delle informazioni e il rapporto qualità/prezzo nella sua fascia e condizione.
   - NON dare 5.0 a tutto. Esempi orientativi: 4.5-4.9 per top di gamma/originali nuovi ben descritti, 3.8-4.4 per prodotti/ricambi buoni e onesti nella fascia media o compatibili di qualità, 3.0-3.7 per articoli molto basici/economici o con limiti evidenti.
   - NON penalizzare un prodotto economico o artigianale solo perché costa poco: valuta ciò che offre rispetto a quello che è.
2. COMMENTO BREVE SEMPRE VISIBILE ("summary", MASSIMO 240 caratteri, max 3 righe):
   - Vai subito al sodo: cos'è davvero, a cosa serve nella pratica e qual è il suo limite principale.
   - Tono da giudice neutro e diretto, zero frasi pubblicitarie ("imperdibile", "fantastico", "approfitta").
3. APPROFONDIMENTO ESPANDIBILE ("pros" e "cons"):
   - "pros": 2 o 3 punti secchi su ciò che fa bene o sulle caratteristiche tecniche reali utili.
   - "cons": 1 o 3 punti secchi sui limiti reali, su ciò che NON fa, o su ciò a cui fare attenzione.
4. REGOLA D'ORO SULLE VARIANTI E TAGLIE:
   - NON dire MAI che una taglia, un colore o una capacità è "meglio" di un'altra (es. MAI dire "meglio 1TB di 128GB", "meglio taglia L", "meglio Rosso di Beige"): sono scelte personali del cliente!
   - Spiega invece solo le differenze tecniche reali che un cliente normale potrebbe non sapere (es. RAM DDR4 vs DDR5, schermo OLED vs LCD Incell, tessuto leggero estivo vs invernale, ricambio Originale vs Compatibile).
   - Se nell'elenco sono presenti più colori o varianti, NON descrivere il prodotto come se esistesse solo il colore visto in una foto! Parla del modello in generale e cita eventualmente che è disponibile in più varianti.
5. REGOLE SPECIFICHE PER I RICAMBI (se è un RICAMBIO):
   - Specifica chiaramente la qualità reale (Originale vs Compatibile/Aftermarket), i modelli compatibili e se il montaggio fai-da-te presenta rischi o richiede attrezzatura tecnica (e cita se il negozio offre il montaggio).
6. REGOLE SPECIFICHE PER I SERVIZI (se è un SERVIZIO):
   - Spiega con chiarezza cosa include l'intervento, i tempi stimati, come si svolge (in negozio o con ritiro a casa TRIS) e cosa NON è incluso o va verificato prima.
7. NON inventare mai dati tecnici o accessori non presenti nella scheda o nelle foto.
8. RISPONDI ESCLUSIVAMENTE CON UN OGGETTO JSON VALIDO, senza testo fuori dal JSON.

Formato JSON obbligatorio:
{
    "rating": 4.2,
    "summary": "Giudizio breve max 240 caratteri: cos'è, a cosa serve e limite principale.",
    "pros": ["Punto tecnico concreto 1", "Punto tecnico concreto 2"],
    "cons": ["Limite reale o cosa non fa 1", "Cosa verificare 2"]
}`;

            let promptUser = '';
            if (isService) {
                promptUser = `TIPO: SERVIZIO PROFESSIONALE
- Nome Servizio: ${d.productName || d.serviceName || ''}
- Categoria: ${d.productCategory || d.serviceCategory || ''}
- Prezzo / Tariffa: ${d.priceSummary || (d.price > 0 ? `€${d.price}` : 'Su preventivo')}
- Durata stimata: ${d.durationLabel || 'Non specificata'}
- Modalità di svolgimento: ${d.logisticsSummary || 'In negozio'}
- Opzioni a listino: ${d.variantsSummary || 'Nessuna variante multipla'}
- Richiede foto/file o note dal cliente: ${d.customerRequirements || 'No'}
- Descrizione breve: ${d.shortDescription || 'Nessuna'}
- Descrizione completa: ${d.productDescription || d.fullDescription || 'Nessuna'}`;
            } else if (isRicambio) {
                promptUser = `TIPO: RICAMBIO TECNICO
- Nome Ricambio: ${d.productName || ''}
- Settore / Categoria: ${d.productCategory || ''}${d.subCategory ? ` > ${d.subCategory}` : ''}
- Marca / Casa Madre: ${d.brand || 'Non specificata'}
- Qualità Ricambio: ${d.sparePartQuality || 'Non specificata'}
- Codice OEM / Part Number: ${d.oemPartNumber || 'Non indicato'}
- Modelli Compatibili: ${compatModels || 'Non specificati'}
- Condizione: ${d.condition || 'new'}
- Prezzo: €${d.price}
- Montaggio offerto dal negozio: ${d.offersInstallationService ? `Sì, montaggio fisso a €${d.installationPrice ?? 0}` : (d.requiresInstallation ? 'Consigliato montaggio tecnico (non incluso)' : 'No / fai-da-te')}
- Varianti disponibili: ${d.variantsSummary || 'Singola variante'}
- Specifiche Tecniche: ${specsLine || 'Non specificate'}
- Materiale / Dimensioni: ${[d.material, d.dimensions].filter(Boolean).join(' | ') || 'Non specificati'}
- Descrizione breve: ${d.shortDescription || 'Nessuna'}
- Descrizione completa: ${d.productDescription || 'Nessuna'}`;
            } else {
                promptUser = `TIPO: PRODOTTO COMMERCIALE
- Nome Prodotto: ${d.productName || ''}
- Categoria: ${d.productCategory || ''}${d.subCategory ? ` > ${d.subCategory}` : ''}
- Marca / Produttore: ${d.brand || 'Artigianale / Non specificata'}
- Prezzo: €${d.price}
- Condizione: ${d.condition || 'new'}
- Per chi è: ${d.targetAudience || 'Non specificato'}
- Varianti disponibili: ${d.variantsSummary || 'Singolo articolo senza varianti'}
- Specifiche Tecniche: ${specsLine || 'Non specificate'}
- Materiale / Composizione / Dimensioni: ${[d.material, d.composition, d.dimensions].filter(Boolean).join(' | ') || 'Non specificati'}
- Descrizione breve: ${d.shortDescription || 'Nessuna'}
- Descrizione completa: ${d.productDescription || 'Nessuna'}`;
            }

            const hasSearchableIdentity = !isService && Boolean(
                (d.brand && String(d.brand).trim().length > 1 && !String(d.brand).toLowerCase().includes('artigian') && !String(d.brand).toLowerCase().includes('locale')) ||
                (d.oemPartNumber && String(d.oemPartNumber).trim().length > 1)
            );

            let rawJsonText = await callGeminiVertex({
                systemPrompt: promptSystem,
                messages: [{ role: 'user', content: promptUser }],
                imageUrls: imagesToAnalyze,
                temperature: 0.35,
                maxTokens: 1200,
                expectJson: true,
                useGoogleSearch: hasSearchableIdentity
            });

            rawJsonText = rawJsonText.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
            const start = rawJsonText.indexOf('{');
            const end = rawJsonText.lastIndexOf('}');
            if (start !== -1 && end !== -1) rawJsonText = rawJsonText.substring(start, end + 1);

            const parsed = JSON.parse(rawJsonText);
            let numRating = parseFloat(parsed.rating);
            if (isNaN(numRating)) numRating = 4.0;
            numRating = Math.round(Math.min(5.0, Math.max(1.0, numRating)) * 10) / 10;

            const aiJudgmentJSON = {
                rating: numRating,
                summary: String(parsed.summary || '').trim(),
                pros: Array.isArray(parsed.pros) ? parsed.pros.map(x => String(x || '').trim()).filter(Boolean) : [],
                cons: Array.isArray(parsed.cons) ? parsed.cons.map(x => String(x || '').trim()).filter(Boolean) : []
            };

            return res.status(200).json(aiJudgmentJSON);
        }

        // =====================================================================================
        // AZIONE 2: IL CERVELLO DELL'ASSISTENTE (ESTRAZIONE DATI E MEMORIA)
        // =====================================================================================
        else if (action === 'formatta_regole_ai') {
            const { testo_grezzo, memoria_precedente } = payload;

            const promptSystem = `Sei un analista di dati per negozi. Il tuo compito è AGGIORNARE il cervello di un assistente digitale.
Riceverai nuove istruzioni dal negoziante e dovrai unirle a quelle vecchie.

DEVI RISPONDERE ESCLUSIVAMENTE CON UN OGGETTO JSON.

Campi da estrarre/aggiornare:
- store_owner: Nome del titolare.
- phone_fixed: Numero di telefono fisso.
- whatsapp: Numero WhatsApp.
- email_business: Email per i clienti.
- compiled_instructions: Tutto il resto delle regole (prezzi, orari, info) formattate in HTML <ul><li> chiaro e professionale.

REGOLE:
- Se un dato (es. whatsapp) non è presente nel testo nuovo ma c'era nel vecchio, MANTIENI il vecchio.
- Se il testo nuovo dà un nuovo numero, SOSTITUISCI il vecchio.
- compiled_instructions deve essere un unico blocco HTML che unisce tutto in modo logico.`;

            const promptUser = `MEMORIA ATTUALE (JSON): ${memoria_precedente || '{}'}\n\nNUOVE ISTRUZIONI: ${testo_grezzo}`;

            let rawJsonText = await callGeminiVertex({
                systemPrompt: promptSystem,
                messages: [{ role: 'user', content: promptUser }],
                temperature: 0.2,
                maxTokens: 2048,
                expectJson: true
            });

            rawJsonText = rawJsonText.replace(/```json\s*/gi, '').replace(/```/g, '').trim();
            const start = rawJsonText.indexOf('{');
            const end = rawJsonText.lastIndexOf('}');
            if (start !== -1 && end !== -1) rawJsonText = rawJsonText.substring(start, end + 1);

            return res.status(200).json({ risultato: JSON.parse(rawJsonText) });
        }

        // =====================================================================================
        // AZIONE 3: CHAT AI CONCIERGE (VENDITA E PREVENTIVI REAL-TIME CON TRIS)
        // =====================================================================================
        else if (action === 'ai_concierge_chat') {
            const { chatHistory, serviceName, vendorName, rawInstructions, isTrisActive, deliveryStrategy } = payload;

            let logisticInstructions = "";
            if (isTrisActive) {
                logisticInstructions = `
✅ IL MODELLO TRIS È ATTIVO PER QUESTO NEGOZIO.
Spiega al cliente che può pagare ora e:
- Se è una riparazione: Un Rider passerà a ritirare l'oggetto a casa (Logistica: ${deliveryStrategy}).
- Se sono fotocopie/documenti: Può caricare i file subito dopo il pagamento per trovarli già stampati ed evitare la fila.
- Specifica che la sicurezza del ritiro è garantita da contenitori con lucchetto anti-manomissione.`;
            } else {
                logisticInstructions = `
❌ IL MODELLO TRIS NON È ATTIVO.
Informa il cliente che dopo il pagamento dovrà recarsi fisicamente in negozio per consegnare l'oggetto o ritirare il lavoro.`;
            }

            const promptSystem = `Sei l'AI Concierge di Civora per il negozio "${vendorName}".
Servizio richiesto: "${serviceName}".

MANUALE PREZZI E REGOLE DEL NEGOZIO:
${rawInstructions}

ISTRUZIONI LOGISTICHE DA COMUNICARE:
${logisticInstructions}

⚠️ REGOLE DI CHIUSURA VENDITA:
1. Tu NON processi pagamenti. Il tuo compito è convincere il cliente e generare il preventivo finale.
2. Il tuo UNICO modo per far procedere il cliente al pagamento è scrivere il comando:[PRENOTA:valore]
3. Quando il cliente accetta il prezzo, spiegagli i vantaggi logistici (TRIS o Salva-fila) e scrivi SEMPRE il comando[PRENOTA:valore] alla fine del messaggio.
4. NON inventare prezzi. Se non sono nel manuale, chiedi dettagli al cliente per calcolarli.
5. Usa un tono da "Commesso Esperto": cordiale, rassicurante e professionale.`;

            const recentHistory = Array.isArray(chatHistory) ? chatHistory.slice(-15) : [];
            const rispostaAI = await callGeminiVertex({
                systemPrompt: promptSystem,
                messages: recentHistory,
                temperature: 0.5,
                maxTokens: 1200,
                expectJson: false
            });

            return res.status(200).json({ risultato: rispostaAI });
        }

                                        // =====================================================================================
                                                // AZIONE 4: INVIO SMS OTP TRAMITE MACRODROID (PONTE SMARTPHONE) - AGGIORNATO CON IL TUO URL
                                                // =====================================================================================
                                                else if (action === 'invia-sms-negoziante' || action === 'salva-prenotazione-ai') {
                                                                                            return res.status(410).json({ error: 'Funzione dismessa.' });
                                                                                        }

                                        // Se l'azione non è riconosciuta
                                        else {
                                            return res.status(400).json({ error: 'Azione non riconosciuta' });
                                        }

    } catch (error) {
        console.error("Errore nel Router Civora:", error);
        res.status(500).json({ error: error.message });
    }
}
