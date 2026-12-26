/**
 * Fulfills a proxied API response. The test backend has no Atlas connection
 * string, which hides sync, so report one as set up (and offline).
 */
export async function fulfillApi(route, response) {
  if (!/\/api\/sync(\/now)?$/.test(new URL(route.request().url()).pathname) || !response.ok())
    return route.fulfill({ response });
  return route.fulfill({ response, json: { ...(await response.json()), configured: true } });
}
