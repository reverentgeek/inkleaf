// Loaded only by the reembed child process. Never contact a real provider.
globalThis.fetch = async (url, init) => {
  if (
    url !== "https://ai.mongodb.com/v1/embeddings" ||
    JSON.parse(init.body).input_type !== "document"
  ) {
    throw new Error("Unexpected provider request");
  }
  if (process.env.TEST_PROVIDER_OUTAGE === "1") {
    throw new Error("Simulated provider interruption");
  }
  return Response.json({ data: [{ embedding: [1, 0, 0, 0] }] });
};
