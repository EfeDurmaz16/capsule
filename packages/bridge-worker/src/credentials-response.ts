export async function readResponse(response: Response): Promise<string> {
  if (response.status !== 200 || response.redirected || !response.body) {
    await response.body?.cancel();
    throw new Error("Token exchange failed.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > 65_536) throw new Error("Oversized token response.");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}
