import {createRemoteJWKSet, customFetch, errors, jwtVerify} from 'jose';

export const READ_SCOPE = 'quickhost.read';
export const FILES_READ_SCOPE = 'quickhost.files.read';
export const DEPLOY_SCOPE = 'quickhost.deploy';
export type McpScope = typeof READ_SCOPE | typeof DEPLOY_SCOPE | typeof FILES_READ_SCOPE;

export interface McpOAuthOptions {
  issuer: string;
  clientId: string;
  roleClientId: string;
  fetchJwks?: typeof fetch;
}

export type Access = {status: 'anonymous' | 'invalid' | 'unavailable'}
  | {status: 'authenticated'; scopes: Set<string>; roles: Set<string>};

export const MCP_PATH = '/mcp';
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

export function createMcpOAuth(options: McpOAuthOptions, origin: string) {
  const issuer = new URL(options.issuer);
  if (issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.search || issuer.hash
      || !/\/realms\/[^/]+$/.test(issuer.pathname) || issuer.href !== options.issuer) {
    throw new Error('QUICKHOST_MCP_KEYCLOAK_ISSUER must be an exact HTTPS Keycloak realm URL without a trailing slash.');
  }
  if (!options.clientId.trim() || !options.roleClientId.trim()) throw new Error('MCP Keycloak client IDs must be set.');
  const audience = origin + MCP_PATH;
  const metadataUrl = origin + RESOURCE_METADATA_PATH + MCP_PATH;
  const jwks = createRemoteJWKSet(new URL(issuer.href + '/protocol/openid-connect/certs'), {
    timeoutDuration: 3000,
    ...(options.fetchJwks ? {[customFetch]: options.fetchJwks} : {}),
  });

  async function access(authorization?: string): Promise<Access> {
    if (authorization === undefined) return {status: 'anonymous'};
    const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(authorization);
    if (!match || authorization.length > 8192) return {status: 'invalid'};
    try {
      const {payload} = await jwtVerify(match[1], jwks, {
        issuer: issuer.href,
        audience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat'],
      });
      if (payload.typ !== 'Bearer' || payload.azp !== options.clientId || typeof payload.sub !== 'string' || !payload.sub) {
        return {status: 'invalid'};
      }
      const resource = payload.resource_access as Record<string, {roles?: unknown}> | undefined;
      const roles = resource && Object.hasOwn(resource, options.roleClientId)
        ? resource[options.roleClientId]?.roles : undefined;
      return {
        status: 'authenticated',
        scopes: new Set(typeof payload.scope === 'string' ? payload.scope.split(/\s+/) : []),
        roles: new Set(Array.isArray(roles) ? roles.filter(role => typeof role === 'string') : []),
      };
    } catch (error) {
      if (!(error instanceof errors.JOSEError) || error.code === 'ERR_JOSE_GENERIC'
          || error instanceof errors.JWKSInvalid || error instanceof errors.JWKSTimeout) {
        return {status: 'unavailable'};
      }
      return {status: 'invalid'};
    }
  }

  function challenge(scope: McpScope, code: 'invalid_token' | 'insufficient_scope', description: string) {
    return `Bearer resource_metadata="${metadataUrl}", scope="${scope}", error="${code}", error_description="${description}"`;
  }

  return {
    access, challenge,
    discover: {
      resource: audience,
      authorization_servers: [issuer.href],
      scopes_supported: [READ_SCOPE, DEPLOY_SCOPE, FILES_READ_SCOPE],
      bearer_methods_supported: ['header'],
    },
  };
}
