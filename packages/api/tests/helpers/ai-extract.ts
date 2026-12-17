import type { FastifyInstance, LightMyRequestResponse } from 'fastify';

/** A well-formed hash that matches no preview. */
export const UNKNOWN_PREVIEW_HASH = '0'.repeat(64);

/**
 * AI drafting as the web app runs it: POST …/extract/preview, then POST
 * …/extract with the preview's hash. A refused preview (403, 404, 422, 503 …)
 * is returned as it is, since the extract would be refused the same way.
 */
export async function previewThenExtract(
  app: FastifyInstance, reportUrl: string, headers: Record<string, string>,
): Promise<LightMyRequestResponse> {
  const preview = await app.inject({ method: 'POST', url: `${reportUrl}/extract/preview`, headers, payload: {} });
  if (preview.statusCode !== 200) return preview;
  return app.inject({
    method: 'POST', url: `${reportUrl}/extract`, headers, payload: { previewHash: preview.json().preview.previewHash },
  });
}

/** The hash of the current preview, or a hash that matches nothing when the preview is refused. */
export async function currentPreviewHash(app: FastifyInstance, reportUrl: string, headers: Record<string, string>): Promise<string> {
  const preview = await app.inject({ method: 'POST', url: `${reportUrl}/extract/preview`, headers, payload: {} });
  return preview.statusCode === 200 ? preview.json().preview.previewHash : UNKNOWN_PREVIEW_HASH;
}
