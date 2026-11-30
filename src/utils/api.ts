export async function warmUpServer(): Promise<void> {
  try {
    await fetch("/api/health", { method: "GET", cache: "no-store" });
  } catch {
    // Silent warm-up ping; ignore errors
  }
}

function isRetryableNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || "");
  return (
    err instanceof TypeError ||
    /failed to fetch|networkerror|load failed|network request failed|fetch failed|aborted/i.test(msg)
  );
}

export async function postJsonWithRetry<T = any>(
  url: string,
  payload: unknown,
  options?: { retries?: number; fallbackErrorMessage?: string }
): Promise<T> {
  const maxRetries = options?.retries ?? 2;
  const fallbackMsg = options?.fallbackErrorMessage || "Error al procesar la solicitud.";

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const contentType = response.headers.get("content-type") || "";
      const rawText = await response.text();
      let data: any = null;

      if (rawText) {
        if (contentType.includes("application/json")) {
          try {
            data = JSON.parse(rawText);
          } catch {
            data = null;
          }
        } else {
          try {
            data = JSON.parse(rawText);
          } catch {
            data = null;
          }
        }
      }

      if (!response.ok) {
        // Retry transient gateway / cold-start errors (502, 503, 504)
        if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
          continue;
        }

        if (response.status === 413) {
          throw new Error(
            data?.error ||
              "El archivo subido es demasiado pesado. Por favor sube un CV en PDF o Word menor a 15 MB."
          );
        }

        const serverMessage =
          data?.error ||
          (response.status === 502 || response.status === 503 || response.status === 504
            ? "El servidor está iniciando o temporalmente ocupado. Por favor intenta de nuevo en unos segundos."
            : fallbackMsg);

        throw new Error(serverMessage);
      }

      if (data === null) {
        throw new Error("El servidor devolvió una respuesta vacía o inesperada. Intenta nuevamente.");
      }

      return data as T;
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err));

      if (isRetryableNetworkError(err) && attempt < maxRetries) {
        // Wait briefly and retry (handles Render cold starts and proxy keep-alive resets)
        await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
        continue;
      }

      if (isRetryableNetworkError(err)) {
        throw new Error(
          "No se pudo conectar con el servidor en este momento (posible reinicio temporal o conexión inestable). Espera unos segundos e intenta nuevamente."
        );
      }

      throw lastError;
    }
  }

  throw lastError || new Error(fallbackMsg);
}
