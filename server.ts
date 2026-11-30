import express from "express";
import path from "path";
import fs from "fs";
import dotenv from "dotenv";
import { setGlobalDispatcher, Agent } from "undici";
import { GoogleGenAI, Type } from "@google/genai";
import { createServer as createViteServer } from "vite";
import mammoth from "mammoth";

dotenv.config();

// Configure undici global dispatcher to increase fetch timeout to 5 minutes (300000ms)
// This prevents HeadersTimeoutError / UND_ERR_HEADERS_TIMEOUT on Render during long Gemini generation requests.
setGlobalDispatcher(
  new Agent({
    headersTimeout: 300000, // 5 minutes
    bodyTimeout: 300000,    // 5 minutes
    connectTimeout: 60000,  // 1 minute
  })
);

const app = express();
const PORT = process.env.RENDER ? Number(process.env.PORT || 3000) : 3000;

// Prevent unhandled rejections from crashing the server mid-request
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

function sanitizeKey(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "").trim();
}

// Robust API key loader to handle both environment variables and Render's "Secret Files"
function getApiKey(): string {
  if (process.env.GEMINI_API_KEY) {
    const cleaned = sanitizeKey(process.env.GEMINI_API_KEY);
    if (cleaned) {
      process.env.GEMINI_API_KEY = cleaned;
      return cleaned;
    }
  }

  // Render secret file paths and generic fallbacks
  const secretPaths = [
    "/etc/secrets/DefaultGeminiAPIKey",
    "./DefaultGeminiAPIKey",
    "/etc/secrets/GEMINI_API_KEY",
    "./GEMINI_API_KEY",
  ];

  for (const p of secretPaths) {
    try {
      const resolvedPath = path.resolve(p);
      if (fs.existsSync(resolvedPath)) {
        const content = sanitizeKey(fs.readFileSync(resolvedPath, "utf8"));
        if (content) {
          console.log(`Loaded API key from secret file: ${p}`);
          process.env.GEMINI_API_KEY = content;
          return content;
        }
      }
    } catch {
      // Ignore reading errors
    }
  }

  return "";
}

let cachedAiClient: GoogleGenAI | null = null;
let cachedApiKey = "";

function getAiClient(): GoogleGenAI {
  const currentKey = getApiKey();
  if (!currentKey) {
    throw new Error("API_KEY_MISSING: La API Key de Gemini no está configurada.");
  }
  if (!cachedAiClient || cachedApiKey !== currentKey) {
    cachedApiKey = currentKey;
    cachedAiClient = new GoogleGenAI({
      apiKey: currentKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
        timeout: 180000, // 3 minutes in milliseconds
      },
    });
  }
  return cachedAiClient;
}

// Log API key presence at startup
if (!getApiKey()) {
  console.warn("WARNING: GEMINI_API_KEY is missing (checked environment variables and /etc/secrets/DefaultGeminiAPIKey).");
}

async function generateContentWithRetry(params: {
  contents: any;
  config: any;
  model?: string;
}): Promise<any> {
  const ai = getAiClient();
  const primaryModel = params.model || "gemini-4-hydrogen";
  const modelsToTry = Array.from(
    new Set([primaryModel, "gemini-4-hydrogen", "gemini-3.1-flash-lite"])
  );

  let lastError: any = null;

  for (const model of modelsToTry) {
    let attempts = 2;
    let delay = 1000;

    while (attempts > 0) {
      try {
        console.log(`Attempting generateContent using model: ${model} (attempts remaining: ${attempts})`);
        const response = await ai.models.generateContent({
          model: model,
          contents: params.contents,
          config: params.config,
        });
        return response;
      } catch (err: any) {
        lastError = err;
        const errMessage = err?.message || String(err);

        // Fail fast on invalid API key so we don't waste time across models
        if (errMessage.includes("API key not valid") || errMessage.includes("API_KEY_INVALID")) {
          throw err;
        }

        const isTransient =
          errMessage.includes("503") ||
          errMessage.includes("UNAVAILABLE") ||
          errMessage.includes("high demand") ||
          errMessage.includes("429") ||
          errMessage.includes("RESOURCE_EXHAUSTED");

        if (isTransient) {
          console.warn(`Transient Gemini API error with ${model}: ${errMessage}. Retrying in ${delay}ms...`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay *= 2;
          attempts--;
        } else {
          console.error(`Non-transient or configuration error with ${model}: ${errMessage}. Trying next model...`);
          break;
        }
      }
    }
  }

  throw lastError || new Error("Failed to generate content with Gemini API after retries.");
}

function robustParseJson(text: string): any {
  let cleaned = text.trim();
  // Remove markdown code block wraps if present
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\n?/i, "");
    cleaned = cleaned.replace(/\n?```$/, "");
    cleaned = cleaned.trim();
  }
  return JSON.parse(cleaned);
}

app.use(express.json({ limit: "25mb" }));
app.use(express.urlencoded({ limit: "25mb", extended: true }));

// Lightweight health check endpoint for Render warm-up and monitoring
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, timestamp: Date.now() });
});

// API: Evaluate CV against Job Description
app.post("/api/evaluate", async (req, res) => {
  try {
    const { jobDescription, cvText, fileBase64, fileMimeType, fileName } = req.body;

    if (!jobDescription) {
      return res.status(400).json({
        error: "Falta la descripción de la vacante (jobDescription).",
      });
    }

    if (!cvText && !fileBase64) {
      return res.status(400).json({
        error: "Se requiere un texto de CV o un archivo cargado.",
      });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        error: "La API Key de Gemini no está configurada. Por favor, añádela en Settings > Secrets.",
      });
    }

    let cvContentText = cvText || "";

    // Parse Word DOCX if uploaded
    if (fileBase64 && (fileMimeType?.includes("wordprocessingml") || fileMimeType?.includes("msword") || fileName?.endsWith(".docx") || fileName?.endsWith(".doc"))) {
      try {
        const buffer = Buffer.from(fileBase64, "base64");
        const docResult = await mammoth.extractRawText({ buffer });
        cvContentText = docResult.value || "";
      } catch (err: any) {
        console.error("Error parsing DOCX with mammoth:", err);
      }
    }

    // Parse plain text if uploaded
    if (fileBase64 && (fileMimeType?.includes("text/plain") || fileName?.endsWith(".txt") || fileName?.endsWith(".md"))) {
      try {
        cvContentText = Buffer.from(fileBase64, "base64").toString("utf-8");
      } catch (err: any) {
        console.error("Error decoding plain text file:", err);
      }
    }

    const systemInstruction = `
Eres un reclutador técnico senior de Estados Unidos y un experto en optimización de filtros ATS (Applicant Tracking Systems). Tu único objetivo es evaluar si el CV de un candidato de LATAM pasará los filtros automatizados y humanos para un puesto remoto en USA, basándote exclusivamente en la descripción del trabajo (Job Description) provista.

Debes comunicarte en un español muy simple, directo, empático y libre de tecnicismos complejos. El usuario debe entender qué cambiar en menos de 2 minutos.

Tu evaluación debe seguir estrictamente estas reglas de negocio:
1. Analiza las palabras clave, habilidades técnicas, años de experiencia e impacto cuantitativo requeridos en el Job Description.
2. Compara el CV contra esos requerimientos.
3. Identifica errores comunes de CVs de LATAM que no funcionan en USA (ej. incluir foto, fecha de nacimiento, estado civil, o enfocarse en tareas en lugar de logros con métricas).

Debes extraer conscientemente la información real del candidato para mostrar una vista previa interactiva y honesta de su CV actual.

Debes devolver la respuesta en formato JSON estructurado con los siguientes campos obligatorios:
{
  "pasaFiltro": boolean, // true si la puntuación es superior al 80%, false en caso contrario
  "puntuacion": number, // porcentaje del 0 al 100 de qué tan alineado está el CV con la vacante
  "palabrasClaveFaltantes": string[], // Lista de términos específicos del Job Description que el candidato debe agregar a su experiencia
  "impactoYLogros": [
    {
      "original": string, // Parte del CV original que suena a lista de tareas/responsabilidades simples
      "sugerencia": string, // Cómo convertirla en un logro con métricas y números al estilo USA
      "explicacion": string // Explicación breve de por qué es importante el cambio
    }
  ],
  "alertasRojas": string[], // Alertas como foto, dirección, edad, estado civil, mal formato ATS, etc.
  "textoRespuestaObligatoria": string, // El texto de respuesta exactamente con la estructura de markdown obligatoria que se te pide a continuación.
  "parsedName": string, // Nombre real del candidato extraído de su CV original (ej: "Rodrigo Alvarado")
  "parsedTitle": string, // Título profesional actual/deseado real del candidato extraído del CV (ej: "Paid Media Manager")
  "parsedContactInfo": string, // Resumen de los datos de contacto/ubicación/información personal real del candidato que subió (ej: "Perú • +51 977152509 • rodrigoalto25@gmail.com • Casado • Nacimiento: 12 de Marzo")
  "parsedSummary": string, // Breve resumen, extracto o perfil profesional real del candidato extraído de su CV original (máximo 2-3 líneas)
  "parsedExperiences": [
    {
      "companyAndRole": string, // Nombre de la empresa y rol desempeñado, ej: "Haley Marketing Group - Paid Media Manager"
      "bullets": string[] // Las viñetas de tareas/experiencias reales tal cual venían en ese puesto en su CV
    }
  ],
  "parsedSkills": string[], // Habilidades y tecnologías reales listadas en el CV original del candidato
  "extractedCvText": string // El texto completo y crudo que extrajiste de este currículum (o el mismo texto de entrada si ya era texto), el cual servirá para futuras optimizaciones.
}

Estructura de Respuesta Obligatoria para el campo 'textoRespuestaObligatoria':

### 1. Estado del Filtro
[Coloca ÚNICAMENTE "✅ PASA EL FILTRO ATS" si el CV cumple con más del 80% de los requisitos clave, o "❌ NO PASA EL FILTRO ATS" si necesita cambios importantes. No uses términos medios].

### 2. Puntuación Estimada de Coincidencia
[Muestra un porcentaje del 0% al 100% de qué tan alineado está el CV con la vacante, ej: 65%]

### 3. Feedback para Optimizar (Solo si no pasa o si tiene puntos críticos de mejora)
Divide tus recomendaciones en viñetas simples y accionables bajo estos tres pilares si aplica:
* 🔑 Palabras Clave Faltantes: (Lista de términos específicos del Job Description que el candidato debe agregar a su experiencia).
* 📊 Impacto y Logros: (Indica qué partes del CV suenan a \"lista de tareas\" y cómo convertirlas en logros con números o métricas al estilo USA).
* 🚫 Alertas Rojas del Mercado USA: (Si el CV tiene foto, información personal excesiva, o mal formato para ATS, indícalo claramente aquí para que lo elimine).

### 4. Siguiente Paso
"Si realizas los cambios, vuelve a pegar tu CV actualizado aquí abajo para revisarlo nuevamente hasta que logremos el check verde (✅)."
`;

    const contents: any[] = [];

    if (fileBase64 && (fileMimeType === "application/pdf" || fileName?.endsWith(".pdf"))) {
      contents.push({
        inlineData: {
          data: fileBase64,
          mimeType: "application/pdf"
        }
      });
    }

    let userPrompt = `[JOB DESCRIPTION]:\n${jobDescription}\n\n`;

    if (cvContentText && cvContentText.trim()) {
      userPrompt += `[CV CANDIDATO]:\n${cvContentText}\n`;
    } else {
      userPrompt += `[CV CANDIDATO EN ARCHIVO PDF ADJUNTO. Por favor, lee, analiza y extrae el texto de este archivo PDF.]\n`;
    }

    contents.push({
      text: userPrompt
    });

    const response = await generateContentWithRetry({
      model: "gemini-4-hydrogen",
      contents: contents,
      config: {
        systemInstruction: systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            pasaFiltro: { type: Type.BOOLEAN },
            puntuacion: { type: Type.INTEGER },
            palabrasClaveFaltantes: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            impactoYLogros: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  original: { type: Type.STRING },
                  sugerencia: { type: Type.STRING },
                  explicacion: { type: Type.STRING },
                },
                required: ["original", "sugerencia", "explicacion"],
              },
            },
            alertasRojas: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            textoRespuestaObligatoria: { type: Type.STRING },
            parsedName: { type: Type.STRING },
            parsedTitle: { type: Type.STRING },
            parsedContactInfo: { type: Type.STRING },
            parsedSummary: { type: Type.STRING },
            parsedExperiences: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  companyAndRole: { type: Type.STRING },
                  bullets: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                  },
                },
                required: ["companyAndRole", "bullets"],
              },
            },
            parsedSkills: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            extractedCvText: { type: Type.STRING },
          },
          required: [
            "pasaFiltro",
            "puntuacion",
            "palabrasClaveFaltantes",
            "impactoYLogros",
            "alertasRojas",
            "textoRespuestaObligatoria",
            "parsedName",
            "parsedTitle",
            "parsedContactInfo",
            "parsedSummary",
            "parsedExperiences",
            "parsedSkills",
            "extractedCvText",
          ],
        },
      },
    });

    const responseText = response.text;
    if (!responseText) {
      throw new Error("No se recibió respuesta del modelo Gemini.");
    }

    const parsedResult = robustParseJson(responseText);
    res.json(parsedResult);
  } catch (error: any) {
    console.error("Error evaluating CV:", error);
    const msg = error?.message || String(error);
    let friendlyMessage = "Error interno al procesar la evaluación.";
    if (msg.includes("API key not valid") || msg.includes("API_KEY_INVALID")) {
      friendlyMessage = "La clave GEMINI_API_KEY en tu servidor de Render no es válida o está inactiva en Google Cloud. Por favor genera una API Key gratuita en aistudio.google.com/app/apikey y configúrala en Render (Environment Variables).";
    } else if (msg.includes("quota") || msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED")) {
      friendlyMessage = "Límite de cuota temporal en la API de Gemini. Por favor espera 30 segundos e intenta nuevamente.";
    }
    res.status(500).json({
      error: friendlyMessage,
      details: msg,
    });
  }
});

// API: Improve a specific CV bullet point
app.post("/api/improve-bullet", async (req, res) => {
  try {
    const { bullet, jobDescription } = req.body;

    if (!bullet) {
      return res.status(400).json({ error: "El texto de la viñeta ('bullet') es requerido." });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        error: "La API Key de Gemini no está configurada.",
      });
    }

    const systemInstruction = `
Eres un reclutador técnico senior de Estados Unidos y experto en optimización de CVs para ATS.
Tu tarea es tomar una viñeta/frase simple de un CV de un candidato (que usualmente describe una tarea rutinaria) y reescribirla en 3 versiones diferentes y de alta calidad que se enfoquen en LOGROS con IMPACTO cuantitativo (métrica/números/porcentajes) al estilo USA.
Si no hay números provistos, inventa métricas realistas y plausibles que representen un impacto positivo común en ese rol (p. ej., "reducir tiempos en 20%", "mejorar performance en 15%", "liderar equipo de 4 personas") y colócalas entre corchetes para que el candidato sepa que debe editarlas con sus propios números, o ponlas directamente explicando que es un ejemplo para rellenar.

Devuelve la respuesta en formato JSON con la siguiente estructura:
{
  "mejoras": [
    {
      "version": string, // La viñeta mejorada en inglés (los CVs para USA deben ser en inglés) o español (según el idioma de la viñeta del usuario, pero preferiblemente ofrece la versión en inglés ya que es para puestos remotos en USA, y agrega una traducción). Hazla sonar profesional y fuerte.
      "explicacion": string // Breve explicación de por qué esta versión funciona mejor frente a un ATS y reclutadores de USA.
    }
  ]
}
`;

    const userPrompt = `
Viñeta original a mejorar: "${bullet}"
Contexto de la descripción del trabajo (opcional): "${jobDescription || 'No provisto'}"
`;

    const response = await generateContentWithRetry({
      model: "gemini-4-hydrogen",
      contents: userPrompt,
      config: {
        systemInstruction: systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            mejoras: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  version: { type: Type.STRING },
                  explicacion: { type: Type.STRING },
                },
                required: ["version", "explicacion"],
              },
            },
          },
          required: ["mejoras"],
        },
      },
    });

    const responseText = response.text;
    if (!responseText) {
      throw new Error("No se recibió respuesta del modelo Gemini.");
    }

    const parsedResult = robustParseJson(responseText);
    res.json(parsedResult);
  } catch (error: any) {
    console.error("Error improving bullet:", error);
    res.status(500).json({
      error: "Error interno al mejorar la viñeta.",
      details: error?.message || String(error),
    });
  }
});

// API: Generate fully optimized CV draft for Paso 3
app.post("/api/generate-optimized-cv", async (req, res) => {
  try {
    const { jobDescription, cvText } = req.body;

    if (!jobDescription || !cvText) {
      return res.status(400).json({
        error: "Se requiere 'jobDescription' y 'cvText' para generar la optimización total.",
      });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        error: "La API Key de Gemini no está configurada.",
      });
    }

    const systemInstruction = `
Eres un reclutador técnico senior de Estados Unidos y experto en redactar CVs exitosos y de alto impacto para el mercado americano.
Tu tarea es tomar el CV de un candidato de LATAM (usualmente con debilidades en el formato, datos personales excesivos y descripción pasiva de tareas) y generar una versión mejorada impecable en inglés.

CRÍTICO - FORMATO REQUERIDO (Estilo Harvard Business School Resume):
Debes formatear el campo "optimizedCvDraft" estrictamente en Markdown elegante con el siguiente esquema clássico de Harvard:

# NOMBRE COMPLETO
Ciudad, País | Teléfono | Correo Electrónico | Enlace a LinkedIn

## PROFESSIONAL SUMMARY
---
[Un párrafo corto de 3-4 líneas extremadamente potente, orientado a resultados, alineado al Job Description provisto, usando verbos de acción fuertes.]

## CORE COMPETENCIES & TECH STACK
---
- **Paid Acquisition / Marketing**: Meta Ads, Google Ads, TikTok Ads, LinkedIn Ads, B2B Sourcing, B2C Funnels
- **Tools & Automation**: Zapier, GoHighLevel, HubSpot, Google Analytics 4
- **Strategic Areas**: Growth Operations, Performance Marketing, A/B Testing, Funnel Optimization

## PROFESSIONAL EXPERIENCE
---
**Nombre de la Empresa** – *Ubicación (o Remote)*
**Título del Puesto / Rol** – *Fecha Inicio – Fecha Fin (ej. Jan 2021 – Present)*
- [Logro cuantificable 1] Empezar con verbo de acción fuerte (ej. "Led", "Engineered", "Scaled", "Optimized") + Tarea + Impacto numérico concreto (porcentaje, dinero en USD, cantidad de leads, ROI, ROAS, etc.).
- [Logro cuantificable 2] Empezar con verbo fuerte + Logro medible.
- [Logro cuantificable 3] ...

**Siguiente Empresa** – *Ubicación*
**Título del Puesto / Rol** – *Fecha Inicio – Fecha Fin*
- [Logro cuantificable 1]...

## EDUCATION
---
**Nombre del Título / Carrera** – *Nombre de la Universidad, Ciudad, País*
*Año de Graduación*

REGLAS DE FORMATO CRÍTICAS:
1. IDIOMA: Todo el borrador de CV ("optimizedCvDraft") debe estar estrictamente en INGLÉS (el estándar de EE.UU.).
2. NINGUNA INFORMACIÓN DISCRIMINATORIA: Elimina por completo fotos, estado civil, fecha de nacimiento, edad, género o dirección exacta.
3. NUEVAS LÍNEAS REALES: Absolutamente NUNCA generes secuencias de caracteres literales como "\\N" o "\\n" en el texto. En su lugar, usa saltos de línea reales de Markdown (pulsando Enter). El texto debe ser fácil de parsear con split("\\n").
4. SIN CENTRAR: No agregues etiquetas HTML de centrado. El formato Markdown básico es suficiente.

Devuelve la respuesta en formato JSON con la siguiente estructura exacta:
{
  "optimizedCvDraft": string, // Borrador de CV con formato Harvard Resume en inglés
  "summaryOfImprovements": string // Breve resumen amigable en español de los cambios clave aplicados
}
`;

    const userPrompt = `
[JOB DESCRIPTION]:
${jobDescription}

[CV ORIGINAL DE LATAM]:
${cvText}
`;

    const response = await generateContentWithRetry({
      model: "gemini-4-hydrogen",
      contents: userPrompt,
      config: {
        systemInstruction: systemInstruction,
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            optimizedCvDraft: { type: Type.STRING },
            summaryOfImprovements: { type: Type.STRING },
          },
          required: ["optimizedCvDraft", "summaryOfImprovements"],
        },
      },
    });

    const responseText = response.text;
    if (!responseText) {
      throw new Error("No se recibió respuesta del modelo Gemini.");
    }

    const parsedResult = robustParseJson(responseText);
    res.json(parsedResult);
  } catch (error: any) {
    console.error("Error generating optimized CV:", error);
    const msg = error?.message || String(error);
    let friendlyMessage = "Error interno al optimizar el CV completo.";
    if (msg.includes("API key not valid") || msg.includes("API_KEY_INVALID")) {
      friendlyMessage = "La clave GEMINI_API_KEY no es válida o está deshabilitada en Google Cloud. Configura una API key válida de Google AI Studio (aistudio.google.com/app/apikey) en Render.";
    }
    res.status(500).json({
      error: friendlyMessage,
      details: msg,
    });
  }
});

// API: Download optimized CV as Word Document (.doc)
app.post("/api/download-docx", (req, res) => {
  try {
    const { cvDraftMarkdown, fileName } = req.body;

    if (!cvDraftMarkdown) {
      return res.status(400).json({ error: "El borrador de CV en Markdown es requerido." });
    }

    // Sanitize any literal \N or \n character sequences
    let bodyContent = cvDraftMarkdown
      .replace(/\\N/gi, "\n")
      .replace(/\\n/gi, "\n")
      .replace(/\\r/gi, "")
      .trim();

    // Remove HTML entities safely
    bodyContent = bodyContent
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

    // Replace bold text: **text**
    bodyContent = bodyContent.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");

    // Replace headings
    bodyContent = bodyContent.replace(/^#\s+(.*?)$/gm, "<h1>$1</h1>");
    bodyContent = bodyContent.replace(/^##\s+(.*?)$/gm, "<h2>$1</h2>");
    bodyContent = bodyContent.replace(/^###\s+(.*?)$/gm, "<h3>$1</h3>");

    // Replace horizontal dividers if any
    bodyContent = bodyContent.replace(/^---\s*$/gm, "<hr />");

    // Replace lists
    const lines = bodyContent.split("\n");
    let inList = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith("* ") || line.startsWith("- ")) {
        const content = line.substring(2).trim();
        if (!inList) {
          lines[i] = "<ul><li>" + content + "</li>";
          inList = true;
        } else {
          lines[i] = "<li>" + content + "</li>";
        }
      } else {
        if (inList) {
          lines[i - 1] = lines[i - 1] + "</ul>";
          inList = false;
        }
        if (line !== "" && !line.startsWith("<h") && !line.startsWith("<ul") && !line.startsWith("<li") && !line.startsWith("<hr")) {
          // If it is in the top header section, style it beautifully
          if (i < 8 && (line.includes("|") || line.includes("@") || line.includes("•"))) {
            lines[i] = '<p class="header-details">' + line + "</p>";
          } else {
            lines[i] = "<p>" + line + "</p>";
          }
        }
      }
    }
    if (inList) {
      lines[lines.length - 1] = lines[lines.length - 1] + "</ul>";
    }

    bodyContent = lines.join("\n");

    const wordHtml = `
<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head>
<meta charset="utf-8">
<title>Harvard Resume Draft</title>
<!--[if gte mso 9]>
<xml>
<w:WordDocument>
  <w:View>Print</w:View>
  <w:Zoom>100</w:Zoom>
  <w:DoNotOptimizeForBrowser/>
</w:WordDocument>
</xml>
<![endif]-->
<style>
  @page {
    size: 8.5in 11in;
    margin: 0.8in 0.8in 0.8in 0.8in;
    mso-header-margin: 0.5in;
    mso-footer-margin: 0.5in;
    mso-paper-source: 0;
  }
  body {
    font-family: 'Georgia', 'Times New Roman', serif;
    font-size: 10.5pt;
    line-height: 1.35;
    color: #000000;
  }
  h1 {
    font-family: 'Georgia', 'Times New Roman', serif;
    font-size: 18pt;
    font-weight: bold;
    color: #000000;
    text-align: center;
    margin-top: 0px;
    margin-bottom: 2px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  .header-details {
    text-align: center;
    font-size: 9pt;
    color: #444444;
    margin-bottom: 12pt;
    margin-top: 0px;
    font-family: Arial, sans-serif;
  }
  h2 {
    font-family: 'Georgia', 'Times New Roman', serif;
    font-size: 11pt;
    font-weight: bold;
    color: #000000;
    border-bottom: 1.5px solid #000000;
    padding-bottom: 1px;
    margin-top: 18pt;
    margin-bottom: 8pt;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  h3 {
    font-family: 'Georgia', 'Times New Roman', serif;
    font-size: 10.5pt;
    font-weight: bold;
    color: #000000;
    margin-top: 8pt;
    margin-bottom: 2pt;
  }
  p {
    margin: 0 0 5pt 0;
  }
  ul {
    margin: 0 0 8pt 0;
    padding-left: 18pt;
  }
  li {
    margin-bottom: 3pt;
  }
  hr {
    border: none;
    border-top: 1.5px solid #000000;
    margin: 12pt 0;
  }
</style>
</head>
<body>
  ${bodyContent}
</body>
</html>
`;

    const downloadName = fileName || "cv_optimizado_usa.doc";
    res.setHeader("Content-Disposition", `attachment; filename="${downloadName}"`);
    res.setHeader("Content-Type", "application/msword; charset=utf-8");
    return res.send(Buffer.from(wordHtml, "utf-8"));
  } catch (error: any) {
    console.error("Error generating DOC file:", error);
    res.status(500).json({ error: "No se pudo generar el archivo de Word." });
  }
});

// --- STRIPE & PLANS PAYMENT INTEGRATION ---
import Stripe from "stripe";

let stripeClient: Stripe | null = null;
function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) {
    return null;
  }
  if (!stripeClient) {
    stripeClient = new Stripe(key, {
      apiVersion: "2025-02-24.acacia" as any,
    });
  }
  return stripeClient;
}

export interface PlanConfig {
  id: "basico" | "postulante" | "empleo_usa";
  name: string;
  priceUsd: number;
  amountCents: number;
  credits: number;
  badge?: string;
  popular?: boolean;
  description: string;
  features: string[];
}

export const ATS_PLANS: Record<string, PlanConfig> = {
  basico: {
    id: "basico",
    name: "Plan Básico",
    priceUsd: 1,
    amountCents: 100,
    credits: 1,
    description: "1 revisión de CV (Pago único)",
    badge: "Acceso Rápido",
    features: [
      "1 Escaneo completo de CV frente a filtros ATS",
      "Diagnóstico exhaustivo de alertas rojas y sesgos",
      "Puntuación ATS sobre 100 y compatibilidad de palabras clave",
      "Exportación en Formato Harvard ATS (Word y PDF/Print)",
    ],
  },
  postulante: {
    id: "postulante",
    name: "Plan Postulante",
    priceUsd: 5,
    amountCents: 500,
    credits: 6,
    popular: true,
    badge: "Más Popular",
    description: "6 revisiones de CV (Pago único)",
    features: [
      "6 Escaneos completos para postular a múltiples ofertas",
      "Reescritura completa al estándar de Estados Unidos",
      "Mejorador interactivo de viñetas con métricas de impacto",
      "Soporte directo para archivos PDF, DOCX y TXT",
      "Historial de revisiones sincronizado en la nube",
    ],
  },
  empleo_usa: {
    id: "empleo_usa",
    name: "Plan Empleo en USA",
    priceUsd: 10,
    amountCents: 1000,
    credits: 12,
    badge: "Mejor Inversión",
    description: "12 revisiones de CV (Pago único)",
    features: [
      "12 Escaneos de CV para búsqueda intensiva de empleo",
      "Adaptación a medida por industria y vacante en USA",
      "Plantilla Harvard Resume optimizada para roles remotos",
      "Asesoría de viñetas con impacto cuantitativo de negocio",
      "Solo $0.83 USD por revisión (El mejor costo por escaneo)",
      "Historial de revisiones permanente",
    ],
  },
};

// Get available plans
app.get("/api/plans", (_req, res) => {
  res.json({
    plans: Object.values(ATS_PLANS),
    stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY),
  });
});

// Create Stripe Checkout Session
app.post("/api/stripe/create-checkout-session", async (req, res) => {
  try {
    const { planId, userId, userEmail, returnUrl } = req.body;

    const selectedPlan = ATS_PLANS[planId];
    if (!selectedPlan) {
      return res.status(400).json({ error: "Plan inválido seleccionado." });
    }

    const stripe = getStripe();

    // If Stripe key is configured, create real Stripe Checkout Session
    if (stripe) {
      const baseUrl = returnUrl || process.env.APP_URL || "http://localhost:3000";
      
      const session = await stripe.checkout.sessions.create({
        payment_method_types: ["card"],
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: `${selectedPlan.name} - ATS Checker USA PLACEMENT`,
                description: `${selectedPlan.description} | ${selectedPlan.credits} revisiones de CV garantizadas`,
                images: ["https://raw.githubusercontent.com/lucide-icons/lucide/main/icons/file-check.png"],
              },
              unit_amount: selectedPlan.amountCents,
            },
            quantity: 1,
          },
        ],
        mode: "payment",
        customer_email: userEmail || undefined,
        metadata: {
          userId: userId || "",
          planId: selectedPlan.id,
          credits: String(selectedPlan.credits),
          amountUsd: String(selectedPlan.priceUsd),
        },
        success_url: `${baseUrl}?stripe_success=true&session_id={CHECKOUT_SESSION_ID}&plan=${selectedPlan.id}&credits=${selectedPlan.credits}`,
        cancel_url: `${baseUrl}?stripe_canceled=true`,
      });

      return res.json({
        url: session.url,
        sessionId: session.id,
        simulated: false,
      });
    } else {
      // In sandbox/preview mode without key: simulate checkout response
      // Allows immediate testing of the credit acquisition flow!
      return res.json({
        simulated: true,
        plan: selectedPlan,
        creditsAdded: selectedPlan.credits,
        message: "Modo simulador de pagos activo (para pagos reales en producción configura STRIPE_SECRET_KEY en las variables de entorno).",
      });
    }
  } catch (error: any) {
    console.error("Error creating checkout session:", error);
    res.status(500).json({ error: error?.message || "Error al crear la sesión de pago." });
  }
});

// Verify Stripe Session
app.post("/api/stripe/verify-session", async (req, res) => {
  try {
    const { sessionId, planId } = req.body;
    const stripe = getStripe();

    if (!stripe) {
      const plan = ATS_PLANS[planId] || ATS_PLANS.basico;
      return res.json({
        verified: true,
        simulated: true,
        credits: plan.credits,
        planId: plan.id,
        amount: plan.priceUsd,
      });
    }

    if (!sessionId) {
      return res.status(400).json({ error: "sessionId es requerido." });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status === "paid") {
      const planFromMeta = session.metadata?.planId || planId || "basico";
      const creditsFromMeta = session.metadata?.credits ? parseInt(session.metadata.credits, 10) : (ATS_PLANS[planFromMeta]?.credits || 1);
      
      return res.json({
        verified: true,
        paid: true,
        credits: creditsFromMeta,
        planId: planFromMeta,
        amount: (session.amount_total || 100) / 100,
      });
    } else {
      return res.status(400).json({ verified: false, paid: false, status: session.payment_status });
    }
  } catch (error: any) {
    console.error("Error verifying Stripe session:", error);
    res.status(500).json({ error: error?.message || "Error al verificar la sesión de pago." });
  }
});

// Sync / Claim Payment helper endpoint
app.post("/api/stripe/sync-payment", async (req, res) => {
  try {
    const { userId, userEmail, planId, sessionReference } = req.body;
    const selectedPlan = ATS_PLANS[planId] || ATS_PLANS.basico;

    console.log(`[Stripe Sync] Payment claim received for user ${userId} (${userEmail}): Plan ${selectedPlan.name} (${selectedPlan.credits} credits). Ref: ${sessionReference || "manual"}`);

    return res.json({
      success: true,
      credits: selectedPlan.credits,
      planId: selectedPlan.id,
      planName: selectedPlan.name,
      amount: selectedPlan.priceUsd,
      message: `Pago sincronizado con éxito. Se asignaron ${selectedPlan.credits} revisiones al usuario.`,
    });
  } catch (err: any) {
    console.error("Error syncing payment:", err);
    res.status(500).json({ error: err?.message || "Error al sincronizar pago en el servidor." });
  }
});

// Express error handler (e.g. payload too large or malformed JSON)
app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (!err) return next();
  console.error("Express middleware error:", err);
  if (err.type === "entity.too.large" || err.status === 413) {
    return res.status(413).json({
      error: "El archivo subido supera el tamaño máximo permitido (15 MB). Comprime tu PDF o sube un archivo más liviano.",
    });
  }
  if (err.type === "entity.parse.failed" || err.status === 400) {
    return res.status(400).json({
      error: "Formato de solicitud inválido. Intenta recargar la página y volver a intentarlo.",
    });
  }
  return res.status(err.status || 500).json({
    error: err.message || "Error inesperado en el servidor.",
  });
});

// Start server function and setup Vite or static serving
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });

  // Align timeouts with Render / Cloud Run reverse proxies to prevent premature socket resets ("Failed to fetch")
  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;
  server.requestTimeout = 300000;
}

startServer();
