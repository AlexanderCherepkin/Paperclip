// lib/cloud-deploy.mjs — Обработчики Railway API и Supabase Management API
// Инвариант 4: секреты только из env, никогда в логах и текстах ошибок

export class CloudDeployError extends Error {
  constructor(provider, message, status = null) {
    super(`[${provider}] ${message}`);
    this.name = 'CloudDeployError';
    this.provider = provider;
    this.status = status;
  }
}

export function redactSecrets(text, secrets = []) {
  if (typeof text !== 'string') return String(text ?? '');
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      out = out.split(secret).join('***REDACTED***');
    }
  }
  return out;
}

function getEnvSecrets() {
  return [
    process.env.RAILWAY_TOKEN,
    process.env.SUPABASE_ACCESS_TOKEN,
    process.env.CLOUDFLARE_API_TOKEN,
    process.env.GITHUB_TOKEN
  ].filter(Boolean);
}

/**
 * Деплой сервиса на Railway через Railway GraphQL/REST endpoint.
 */
export async function deployRailwayService(opts = {}) {
  const {
    serviceId = process.env.RAILWAY_SERVICE_ID,
    environmentId = process.env.RAILWAY_ENVIRONMENT_ID,
    token = process.env.RAILWAY_TOKEN,
    endpoint = process.env.RAILWAY_API_URL || 'https://backboard.railway.app/graphql/v2',
    fetchImpl = globalThis.fetch
  } = opts;

  const secrets = [...getEnvSecrets(), token].filter(Boolean);

  if (!token) {
    throw new CloudDeployError('railway', 'RAILWAY_TOKEN is missing in environment');
  }
  if (!serviceId || !environmentId) {
    throw new CloudDeployError(
      'railway',
      'serviceId and environmentId are required for Railway deployment'
    );
  }

  const query = `
    mutation ServiceInstanceDeploy($serviceId: String!, $environmentId: String!) {
      serviceInstanceDeploy(serviceId: $serviceId, environmentId: $environmentId)
    }
  `;

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        query,
        variables: { serviceId, environmentId }
      })
    });

    const rawText = await res.text();
    const safeText = redactSecrets(rawText, secrets);

    if (!res.ok) {
      throw new CloudDeployError('railway', `HTTP ${res.status}: ${safeText}`, res.status);
    }

    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      throw new CloudDeployError('railway', `Invalid JSON response: ${safeText}`);
    }

    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const msg = redactSecrets(payload.errors.map((e) => e.message).join('; '), secrets);
      throw new CloudDeployError('railway', `GraphQL error: ${msg}`);
    }

    return {
      ok: true,
      provider: 'railway',
      serviceId,
      environmentId,
      triggered: Boolean(payload?.data?.serviceInstanceDeploy)
    };
  } catch (err) {
    if (err instanceof CloudDeployError) throw err;
    throw new CloudDeployError('railway', redactSecrets(err.message, secrets));
  }
}

/**
 * Применение SQL-миграции через Supabase Management API.
 */
export async function applySupabaseMigration(opts = {}) {
  const {
    projectRef = process.env.SUPABASE_PROJECT_REF,
    name,
    sql,
    token = process.env.SUPABASE_ACCESS_TOKEN,
    baseUrl = process.env.SUPABASE_API_URL || 'https://api.supabase.com/v1',
    fetchImpl = globalThis.fetch
  } = opts;

  const secrets = [...getEnvSecrets(), token].filter(Boolean);

  if (!token) {
    throw new CloudDeployError('supabase', 'SUPABASE_ACCESS_TOKEN is missing in environment');
  }
  if (!projectRef || !sql) {
    throw new CloudDeployError('supabase', 'projectRef and sql are required');
  }

  const url = `${baseUrl}/projects/${encodeURIComponent(projectRef)}/database/migrations`;

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        name: name || `nexus_migration_${Date.now()}`,
        query: sql
      })
    });

    const rawText = await res.text();
    const safeText = redactSecrets(rawText, secrets);

    if (!res.ok) {
      throw new CloudDeployError('supabase', `HTTP ${res.status}: ${safeText}`, res.status);
    }

    return {
      ok: true,
      provider: 'supabase',
      projectRef,
      data: rawText ? JSON.parse(rawText) : {}
    };
  } catch (err) {
    if (err instanceof CloudDeployError) throw err;
    throw new CloudDeployError('supabase', redactSecrets(err.message, secrets));
  }
}

/**
 * Деплой Edge Function через Supabase Management API.
 */
export async function deploySupabaseEdgeFunction(opts = {}) {
  const {
    projectRef = process.env.SUPABASE_PROJECT_REF,
    slug,
    code,
    verifyJwt = true,
    token = process.env.SUPABASE_ACCESS_TOKEN,
    baseUrl = process.env.SUPABASE_API_URL || 'https://api.supabase.com/v1',
    fetchImpl = globalThis.fetch
  } = opts;

  const secrets = [...getEnvSecrets(), token].filter(Boolean);

  if (!token) {
    throw new CloudDeployError('supabase', 'SUPABASE_ACCESS_TOKEN is missing in environment');
  }
  if (!projectRef || !slug || !code) {
    throw new CloudDeployError('supabase', 'projectRef, slug, and code are required');
  }

  const url = `${baseUrl}/projects/${encodeURIComponent(projectRef)}/functions/deploy?slug=${encodeURIComponent(slug)}`;

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        slug,
        name: slug,
        verify_jwt: verifyJwt,
        entrypoint_path: 'index.ts',
        body: code
      })
    });

    const rawText = await res.text();
    const safeText = redactSecrets(rawText, secrets);

    if (!res.ok) {
      throw new CloudDeployError('supabase', `HTTP ${res.status}: ${safeText}`, res.status);
    }

    return {
      ok: true,
      provider: 'supabase',
      projectRef,
      slug,
      data: rawText ? JSON.parse(rawText) : {}
    };
  } catch (err) {
    if (err instanceof CloudDeployError) throw err;
    throw new CloudDeployError('supabase', redactSecrets(err.message, secrets));
  }
}
