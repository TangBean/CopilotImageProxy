// This factory runs inside the upstream page. Its refresh and pagination requests
// keep their native request IDs and guards when publishing data to these hooks.
export function createUsageViewerClient({
  state, render, renderHourly, renderCredits, getConnectionKey, deriveEndpointUrl, fetchJson,
  getErrorMessage, canReadTitles, buildRequestHeaders,
}) {
  const isolatedHourlyError = 'Hourly output speed is unavailable for isolated API keys.';
  const isolatedCreditsError = 'Unavailable for isolated API keys.';
  let context = null;

  function clearCredits(error = null) {
    state.isTokenUsageCreditsLoading = false;
    state.tokenUsageCredits = null;
    state.tokenUsageCreditsError = error;
  }

  function connectionChanged() {
    context = null;
    clearCredits();
    state.isTokenUsageHourlyLoading = false;
    state.tokenUsageHourlySummary = null;
    state.tokenUsageHourlyError = null;
  }

  function isolationChanged(isolated) {
    if (context) context.titles = null;
    clearCredits(isolated ? isolatedCreditsError : null);
    state.tokenUsageHourlySummary = null;
    state.tokenUsageHourlyError = isolated && state.tokenUsagePeriod === 'today' ? isolatedHourlyError : null;
  }

  function beginRefresh(period) {
    const key = getConnectionKey();
    if (!context || context.key !== key || context.period !== period) {
      state.tokenUsageDailySummary = null;
      state.tokenUsageHourlySummary = null;
      state.tokenUsageCredits = null;
    }
    context = { key, period, titles: null };
    state.isTokenUsageHourlyLoading = period === 'today';
    state.tokenUsageHourlyError = null;
    state.isTokenUsageCreditsLoading = true;
    state.tokenUsageCreditsError = null;
  }

  async function fetchTrend(usageUrl, period, name) {
    const url = new URL(deriveEndpointUrl(usageUrl, 'token-usage/' + name));
    url.searchParams.set('period', period);
    // Only the native usage endpoints determine the connection's API key isolation.
    return fetchJson(url.toString(), () => false);
  }

  function hourlyFailed(message) {
    state.isTokenUsageHourlyLoading = false;
    state.tokenUsageHourlySummary = null;
    state.tokenUsageHourlyError = message;
  }

  function refreshFailed(message) {
    hourlyFailed(message);
    clearCredits(message);
  }

  async function publishHourly(nativeResults, usageUrl, period, isCurrentRequest) {
    // The native responses establish key isolation before any global chart can appear.
    const [, hourly] = await Promise.allSettled([nativeResults, fetchTrend(usageUrl, period, 'hourly')]);
    if (!isCurrentRequest()) return;
    if (hourly.status === 'rejected') hourlyFailed(getErrorMessage(hourly.reason));
    else if (state.isolateApiKeyUsage) hourlyFailed(isolatedHourlyError);
    else {
      state.isTokenUsageHourlyLoading = false;
      state.tokenUsageHourlySummary = hourly.value;
      state.tokenUsageHourlyError = null;
    }
    renderHourly();
  }

  async function publishCredits(nativeResults, usageUrl, period, isCurrentRequest) {
    await nativeResults;
    if (!isCurrentRequest()) return;
    if (state.isolateApiKeyUsage) {
      clearCredits(isolatedCreditsError);
      return;
    }
    try {
      const history = await fetchTrend(usageUrl, period, 'credits');
      if (!isCurrentRequest() || state.isolateApiKeyUsage) return;
      if (!Array.isArray(history?.days)) throw new Error('Invalid daily credit response.');
      state.tokenUsageCredits = history;
      state.isTokenUsageCreditsLoading = false;
    } catch (error) {
      if (!isCurrentRequest() || state.isolateApiKeyUsage) return;
      clearCredits(getErrorMessage(error));
    }
    renderCredits();
  }

  function settle(nativeRequests, usageUrl, period, isCurrentRequest) {
    const nativeResults = Promise.allSettled(nativeRequests);
    void publishCredits(nativeResults, usageUrl, period, isCurrentRequest);
    if (period === 'today') void publishHourly(nativeResults, usageUrl, period, isCurrentRequest);
    return nativeResults;
  }

  function titlesAllowed() {
    return context && context.key === getConnectionKey() && !state.isolateApiKeyUsage && canReadTitles();
  }

  async function loadTitles() {
    if (!titlesAllowed() || context.titles) return;
    const pages = [state.tokenUsageEventsPage, state.tokenUsageSessionsPage];
    if (!pages.some(page => page?.items?.some(row => row?.session_id))) return;

    const lookup = {};
    context.titles = lookup;
    try {
      const response = await fetch('/__session-titles', {
        headers: buildRequestHeaders(), mode: 'same-origin', redirect: 'error', cache: 'no-store',
      });
      if (!response.ok) return;
      const titles = await response.json();
      if (!titles || typeof titles !== 'object' || context?.titles !== lookup || !titlesAllowed()) return;
      lookup.values = titles;
      render('usage');
    } catch { /* The raw session ID remains visible until the next refresh. */ }
  }

  function sessionTitle(id) {
    const titles = context?.titles?.values;
    if (!titles || !titlesAllowed()) return id;
    return Object.hasOwn(titles, id) && typeof titles[id] === 'string' ? titles[id] : id;
  }

  return { connectionChanged, isolationChanged, beginRefresh, settle, refreshFailed, loadTitles, sessionTitle };
}
