const { calculateAuthorizationHeader } = require('./veracode-hmac');

const DEFAULT_API_BASE_URL = 'https://api.veracode.com';

function stripEuCredentialPrefix(value) {
  if (!value || typeof value !== 'string') {
    return value;
  }
  if (!value.startsWith('vera01ei-')) {
    return value;
  }
  return value.split('-').slice(1).join('-');
}

function parseResponseBody(text) {
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    return text;
  }
}

class VeracodeClient {
  constructor({ apiId, apiKey, apiBaseUrl = DEFAULT_API_BASE_URL }) {
    this.apiBaseUrl = apiBaseUrl || DEFAULT_API_BASE_URL;
    this.rawApiId = apiId;
    this.rawApiKey = apiKey;
    this.host = this.resolveHost();
    this.apiId = this.normalizeApiId();
    this.apiKey = this.normalizeApiKey();
  }

  resolveHost() {
    if ((this.rawApiId || '').startsWith('vera01ei-')) {
      return 'api.veracode.eu';
    }
    return new URL(this.apiBaseUrl).host;
  }

  normalizeApiId() {
    return stripEuCredentialPrefix(this.rawApiId);
  }

  normalizeApiKey() {
    return stripEuCredentialPrefix(this.rawApiKey);
  }

  buildPathWithQuery(path, query) {
    const cleanPath = path.startsWith('/') ? path : `/${path}`;
    const params = new URLSearchParams();
    Object.entries(query || {}).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') {
        return;
      }
      params.set(key, String(value));
    });
    const queryString = params.toString();
    return queryString ? `${cleanPath}?${queryString}` : cleanPath;
  }

  async request(method, path, { query, body } = {}) {
    const pathWithQuery = this.buildPathWithQuery(path, query);
    const url = `https://${this.host}${pathWithQuery}`;
    const headers = {
      Authorization: calculateAuthorizationHeader({
        id: this.apiId,
        key: this.apiKey,
        host: this.host,
        url: pathWithQuery,
        method,
      }),
    };

    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const response = await fetch(url, {
      method,
      headers,
      body: payload,
    });
    const text = await response.text();
    const parsedBody = parseResponseBody(text);

    if (!response.ok) {
      const detail = typeof parsedBody === 'string' ? parsedBody : JSON.stringify(parsedBody);
      throw new Error(`Veracode API ${method} ${pathWithQuery} failed (${response.status}): ${detail}`);
    }

    return parsedBody;
  }

  async listApplicationsByName(name) {
    return this.request('GET', '/appsec/v1/applications', { query: { name } });
  }

  async getApplicationByExactName(name) {
    const response = await this.listApplicationsByName(name);
    const applications = response?._embedded?.applications || [];
    return applications.find((application) => application?.profile?.name === name) || null;
  }

  async getApplicationByGuid(guid) {
    return this.request('GET', `/appsec/v1/applications/${guid}`);
  }

  async createApplication(profile) {
    return this.request('POST', '/appsec/v1/applications', { body: { profile } });
  }

  async updateApplication(guid, profile) {
    return this.request('PUT', `/appsec/v1/applications/${guid}`, { body: { profile } });
  }
}

module.exports = {
  VeracodeClient,
};
