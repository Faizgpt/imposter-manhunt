import { createServer } from "node:http";
import type { Server as HttpServer } from "node:http";
import { isIP } from "node:net";
import type { AddressInfo } from "node:net";
import { Client } from "pg";
import type { PoolConfig } from "pg";
import { parseIntoClientConfig } from "pg-connection-string";
import { isDeepStrictEqual } from "node:util";
import {
  GAME_EVENTS,
  IMPOSTOR_EVENTS,
  ROOM_EVENTS,
  WORD_IMPOSTOR_EVENTS,
  MANHUNT_EVENTS,
} from "@impostor/api";
import { Server } from "socket.io";
import type { BackendConfig } from "./config/env.js";
import { createApp } from "./app.js";
import type { BackendReadinessResponse } from "./app.js";
import { ClassicImpostorService } from "./games/imposter/classic-game-service.js";
import { WordImpostorService } from "./games/imposter/word-game-service.js";
import { ManhuntGameService } from "./manhunt/manhunt-game-service.js";
import { GuestProfileService } from "./guest-profiles/guest-profile-service.js";
import { RoomService } from "./rooms/room-service.js";
import { createPostgresPool } from "./db/postgres.js";
import type { RoomPersistenceCommands } from "./rooms/room-persistence-commands.js";
import {
  DurableRoomRuntime,
} from "./rooms/durable-room-runtime.js";
import type {
  DurableRoomRuntimeDependencies,
} from "./rooms/durable-room-runtime.js";
import type {
  PrepareForRuntimeRecoveryInput,
} from "./rooms/postgres-room-repository.js";
import { attachRoomSocketHandlers } from "./sockets/room-handlers.js";
import type {
  GameSocketServer,
  InterServerEvents,
  SocketData,
} from "./sockets/socket-types.js";
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from "./sockets/socket-types.js";
import { isOriginAllowed } from "./utils/cors.js";
import { getClientIp } from "./utils/client-ip.js";
import { isSecureTransport } from "./utils/transport.js";

export interface BackendServer {
  app: ReturnType<typeof createApp>;
  httpServer: HttpServer;
  io: GameSocketServer;
  roomService: RoomService;
  classicImpostorService: ClassicImpostorService;
  wordImpostorService: WordImpostorService;
  manhuntGameService: ManhuntGameService;
  getReadiness(): BackendReadinessResponse;
  listen(): Promise<AddressInfo>;
  close(): Promise<void>;
}

export function createBackendServer(
  config: BackendConfig,
  roomService = new RoomService(),
  guestProfileService = new GuestProfileService(config.guestProfiles),
): BackendServer {
  return buildBackendServer(
    config,
    roomService,
    guestProfileService,
  );
}

export interface DurableBackendServerOptions {
  readonly poolConfig: PoolConfig;
  readonly recoveryInput?: PrepareForRuntimeRecoveryInput;
  readonly runtimeDependencies?: Partial<DurableRoomRuntimeDependencies>;
  readonly roomService?: RoomService;
}

const DEFAULT_POSTGRES_PORT = 5432;
const DEFAULT_POSTGRES_APPLICATION_NAME = "imposter-durable-runtime";
const EMPTY_POSTGRES_OPTIONS = " ";

type NormalizedDurablePoolConfig = PoolConfig & {
  readonly binary: boolean;
  readonly replication: string;
};

type DurableStartupFailurePhase =
  | "configuration"
  | "native_driver"
  | "runtime_construction"
  | "runtime_initialization"
  | "room_recovery"
  | "backend_construction"
  | "listen"
  | "listen_cleanup"
  | "startup_cleanup"
  | "shutdown";

class DurableBackendOperationError extends TypeError {
  constructor(readonly phase: DurableStartupFailurePhase) {
    super("Durable backend operation failed.");
    this.name = "DurableBackendOperationError";
  }
}

class DurablePostgresClient extends Client {
  constructor(config?: ConstructorParameters<typeof Client>[0]) {
    super(config);
    const binary = typeof config === "object" && config !== null
      && Reflect.get(config, "binary") === true;
    Reflect.set(this, "binary", binary);
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertDurablePoolOptionsSupported(
  poolConfig: PoolConfig,
  parsedConnectionConfig?: PoolConfig,
): void {
  for (const key of ["stream", "connection"] as const) {
    if (
      Reflect.has(poolConfig, key)
      || (
        parsedConnectionConfig !== undefined
        && Object.prototype.hasOwnProperty.call(parsedConnectionConfig, key)
      )
    ) {
      throw new TypeError(
        "Custom PostgreSQL connection hooks are not supported by the durable runtime.",
      );
    }
  }

  for (const key of ["log", "onConnect", "verify"] as const) {
    if (
      Reflect.get(poolConfig, key) !== undefined
      || (
        parsedConnectionConfig !== undefined
        && Object.prototype.hasOwnProperty.call(parsedConnectionConfig, key)
      )
    ) {
      throw new TypeError(
        "Custom PostgreSQL pool callbacks are not supported by the durable runtime.",
      );
    }
  }
  if (
    (poolConfig.Promise !== undefined && poolConfig.Promise !== Promise)
    || (
      parsedConnectionConfig !== undefined
      && Object.prototype.hasOwnProperty.call(parsedConnectionConfig, "Promise")
    )
  ) {
    throw new TypeError(
      "Custom PostgreSQL pool callbacks are not supported by the durable runtime.",
    );
  }
}

const SUPPORTED_DURABLE_TLS_OPTIONS = new Set([
  "ca",
  "cert",
  "crl",
  "key",
  "passphrase",
  "pfx",
  "rejectUnauthorized",
]);

function assertSupportedDurableSslOptions(
  ssl: PoolConfig["ssl"],
): void {
  if (ssl === undefined || typeof ssl === "boolean") {
    return;
  }
  if (typeof ssl !== "object" || ssl === null || Array.isArray(ssl)) {
    throw new TypeError("Durable PostgreSQL TLS configuration is invalid.");
  }
  for (const key of Reflect.ownKeys(ssl)) {
    if (typeof key !== "string" || !SUPPORTED_DURABLE_TLS_OPTIONS.has(key)) {
      throw new TypeError("Unsupported durable PostgreSQL TLS option.");
    }
  }
  const rejectUnauthorized = Reflect.get(ssl, "rejectUnauthorized");
  if (rejectUnauthorized !== undefined && rejectUnauthorized !== true) {
    throw new TypeError(
      "Durable PostgreSQL TLS configuration must verify certificates.",
    );
  }
}

function logDurablePoolDiagnostic(event: string, error: string): void {
  try {
    console.error(JSON.stringify({ level: "error", event, error }));
  } catch {
    // Diagnostics must not escape the pool error handler.
  }
}

function conflictingConnectionSettings(): never {
  throw new TypeError("Conflicting durable PostgreSQL connection settings.");
}

function assertJavaScriptPostgresClient(): void {
  if (
    Boolean(process.env.NODE_PG_FORCE_NATIVE)
    || typeof Reflect.get(Client.prototype, "_getPassword") !== "function"
  ) {
    throw new DurableBackendOperationError("native_driver");
  }
}

function isLoopbackHost(host: string): boolean {
  if (host.startsWith("/")) {
    return true;
  }

  const unwrappedHost = host.replace(/^\[|\]$/g, "");
  const normalizedHost = unwrappedHost.toLowerCase();
  if (normalizedHost === "localhost") {
    return true;
  }
  if (isIP(normalizedHost) === 4) {
    return Number(normalizedHost.split(".")[0]) === 127;
  }
  if (isIP(normalizedHost) === 6) {
    try {
      return new URL(`http://[${normalizedHost}]/`).hostname === "[::1]";
    } catch {
      return false;
    }
  }
  return false;
}

function validatePostgresPort(port: unknown): number {
  if (
    typeof port !== "number"
    || !Number.isInteger(port)
    || port < 1
    || port > 65_535
  ) {
    throw new TypeError(
      "Durable PostgreSQL port must be an integer between 1 and 65535.",
    );
  }
  return port;
}

function cloneSslSettings(
  ssl: PoolConfig["ssl"] | undefined,
): PoolConfig["ssl"] | undefined {
  if (typeof ssl !== "object" || ssl === null) {
    return ssl;
  }
  const cloned = { ...ssl };
  for (const key of ["ca", "cert", "key", "crl"] as const) {
    const value = Reflect.get(ssl, key);
    if (Buffer.isBuffer(value)) {
      Reflect.set(cloned, key, Buffer.from(value));
    } else if (Array.isArray(value)) {
      Reflect.set(
        cloned,
        key,
        value.map((item) => Buffer.isBuffer(item) ? Buffer.from(item) : item),
      );
    }
  }
  return cloned;
}

function mergeSslSettings(
  uriSsl: PoolConfig["ssl"] | undefined,
  explicitSsl: PoolConfig["ssl"] | undefined,
): PoolConfig["ssl"] | undefined {
  if (uriSsl === undefined) {
    return cloneSslSettings(explicitSsl);
  }
  if (explicitSsl === undefined) {
    return cloneSslSettings(uriSsl);
  }

  if (typeof uriSsl === "boolean" || typeof explicitSsl === "boolean") {
    if (
      (uriSsl === false && explicitSsl !== false)
      || (explicitSsl === false && uriSsl !== false)
    ) {
      return conflictingConnectionSettings();
    }
    if (typeof uriSsl === "object") {
      return cloneSslSettings(uriSsl);
    }
    if (typeof explicitSsl === "object") {
      return cloneSslSettings(explicitSsl);
    }
    return uriSsl;
  }

  for (const [key, value] of Object.entries(uriSsl)) {
    if (
      Object.prototype.hasOwnProperty.call(explicitSsl, key)
      && !isDeepStrictEqual(value, Reflect.get(explicitSsl, key))
    ) {
      return conflictingConnectionSettings();
    }
  }
  return cloneSslSettings({ ...uriSsl, ...explicitSsl });
}

function getUriQueryValue(
  uri: URL | undefined,
  key: string,
): string | undefined {
  const values = uri
    ? [...uri.searchParams.entries()]
      .filter(([queryKey]) => queryKey.toLowerCase() === key.toLowerCase())
      .map(([, value]) => value)
    : [];
  if (values.some((value) => value !== values[0])) {
    return conflictingConnectionSettings();
  }
  return values.length === 0 ? undefined : values[values.length - 1];
}

function decodeUriValue(value: string, decode: (value: string) => string): string {
  try {
    return decode(value);
  } catch {
    throw new TypeError("Durable PostgreSQL connection string is invalid.");
  }
}

function normalizeUriHost(host: string): string {
  return decodeUriValue(host, decodeURIComponent)
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.$/, "");
}

function getUriAuthorityCredentials(uri: URL): {
  readonly hasUser: boolean;
  readonly user: string;
  readonly hasPassword: boolean;
  readonly password: string;
} {
  const authority = uri.href.match(/^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i)?.[1];
  if (authority === undefined) {
    throw new TypeError("Durable PostgreSQL connection string is invalid.");
  }
  const atIndex = authority.lastIndexOf("@");
  if (atIndex === -1) {
    return { hasUser: false, user: "", hasPassword: false, password: "" };
  }

  const userInfo = authority.slice(0, atIndex);
  const passwordSeparator = userInfo.indexOf(":");
  return {
    hasUser: true,
    user: decodeUriValue(
      passwordSeparator === -1
        ? userInfo
        : userInfo.slice(0, passwordSeparator),
      decodeURIComponent,
    ),
    hasPassword: passwordSeparator !== -1,
    password: decodeUriValue(
      passwordSeparator === -1 ? "" : userInfo.slice(passwordSeparator + 1),
      decodeURIComponent,
    ),
  };
}

function assertConsistentUriConnectionComponents(uri: URL): void {
  const queryValues = new Map<string, string>();
  for (const [rawKey, value] of uri.searchParams.entries()) {
    const key = rawKey.toLowerCase();
    if (queryValues.has(key) && queryValues.get(key) !== value) {
      return conflictingConnectionSettings();
    }
    queryValues.set(key, value);
  }

  const queryHost = getUriQueryValue(uri, "host");
  if (
    queryHost !== undefined
    && uri.hostname !== ""
    && normalizeUriHost(queryHost) !== normalizeUriHost(uri.hostname)
  ) {
    return conflictingConnectionSettings();
  }

  const queryPort = getUriQueryValue(uri, "port");
  let queryPortNumber: number | undefined;
  if (queryPort !== undefined) {
    if (!/^\d+$/.test(queryPort)) {
      throw new TypeError(
        "Durable PostgreSQL port must be an integer between 1 and 65535.",
      );
    }
    queryPortNumber = validatePostgresPort(Number(queryPort));
  }
  const authorityPort = uri.port === ""
    ? undefined
    : validatePostgresPort(Number(uri.port));
  if (
    queryPortNumber !== undefined
    && authorityPort !== undefined
    && queryPortNumber !== authorityPort
  ) {
    return conflictingConnectionSettings();
  }

  const authorityCredentials = getUriAuthorityCredentials(uri);
  const queryUser = getUriQueryValue(uri, "user");
  if (
    authorityCredentials.hasUser
    && queryUser !== undefined
    && queryUser !== authorityCredentials.user
  ) {
    return conflictingConnectionSettings();
  }
  const queryPassword = getUriQueryValue(uri, "password");
  if (
    authorityCredentials.hasPassword
    && queryPassword !== undefined
    && queryPassword !== authorityCredentials.password
  ) {
    return conflictingConnectionSettings();
  }

  const path = uri.pathname.slice(1);
  const pathDatabase = path.length === 0
    ? undefined
    : decodeUriValue(path, decodeURI);
  const queryDatabase = getUriQueryValue(uri, "database");
  if (
    pathDatabase !== undefined
    && queryDatabase !== undefined
    && queryDatabase !== pathDatabase
  ) {
    return conflictingConnectionSettings();
  }
}

function normalizeUriSsl(
  parsedSsl: PoolConfig["ssl"] | undefined,
  uri: URL | undefined,
): PoolConfig["ssl"] | undefined {
  if (parsedSsl !== undefined) {
    return parsedSsl;
  }

  const querySsl = getUriQueryValue(uri, "ssl");
  if (querySsl === undefined) {
    return undefined;
  }
  switch (querySsl.trim().toLowerCase()) {
    case "true":
    case "1":
      return true;
    case "false":
    case "0":
    case "disable":
      return false;
    case "no-verify":
      return { rejectUnauthorized: false };
    default:
      throw new TypeError("Durable PostgreSQL SSL configuration is invalid.");
  }
}

function normalizeRemoteSsl(
  ssl: PoolConfig["ssl"] | undefined,
  uriSslMode: string | undefined,
): NonNullable<PoolConfig["ssl"]> {
  assertSupportedDurableSslOptions(ssl);
  const normalizedMode = uriSslMode?.trim().toLowerCase();
  if (
    normalizedMode === "disable"
    || normalizedMode === "no-verify"
    || normalizedMode === "prefer"
  ) {
    throw new TypeError(
      "Remote durable PostgreSQL connections require verified TLS.",
    );
  }

  if (ssl === false) {
    throw new TypeError(
      "Remote durable PostgreSQL connections require verified TLS.",
    );
  }
  if (ssl === undefined || ssl === true) {
    return { rejectUnauthorized: true };
  }

  const rejectUnauthorized = Reflect.get(ssl, "rejectUnauthorized");
  const checkServerIdentity = Reflect.get(ssl, "checkServerIdentity");
  if (
    rejectUnauthorized === false
    || (rejectUnauthorized !== undefined && typeof rejectUnauthorized !== "boolean")
    || checkServerIdentity !== undefined
  ) {
    throw new TypeError(
      "Remote durable PostgreSQL connections require verified TLS.",
    );
  }
  const clonedSsl = cloneSslSettings(ssl);
  if (typeof clonedSsl !== "object" || clonedSsl === null) {
    throw new TypeError("Remote durable PostgreSQL connections require verified TLS.");
  }
  return { ...clonedSsl, rejectUnauthorized: true };
}

function normalizeReplicationSetting(
  uriValue: unknown,
  explicitValue: unknown,
): string {
  const normalize = (value: unknown): string => {
    if (value === undefined || value === false || value === "false") {
      return "false";
    }
    if (value === true || value === "true") {
      return "true";
    }
    if (value === "database") {
      return "database";
    }
    throw new TypeError("Durable PostgreSQL replication configuration is invalid.");
  };

  const normalizedUriValue = normalize(uriValue);
  const normalizedExplicitValue = normalize(explicitValue);
  if (
    uriValue !== undefined
    && explicitValue !== undefined
    && normalizedUriValue !== normalizedExplicitValue
  ) {
    return conflictingConnectionSettings();
  }
  return explicitValue === undefined ? normalizedUriValue : normalizedExplicitValue;
}

function explicitPasswordProvider(
  password: PoolConfig["password"],
): NonNullable<PoolConfig["password"]> {
  if (typeof password === "function") {
    return async () => {
      try {
        const resolvedPassword = await password();
        if (typeof resolvedPassword !== "string" || resolvedPassword.length === 0) {
          throw new Error("invalid password result");
        }
        return resolvedPassword;
      } catch {
        throw new Error("PostgreSQL password provider failed.");
      }
    };
  }
  if (typeof password === "string" && password.length > 0) {
    return () => password;
  }
  if (password !== undefined && typeof password !== "string") {
    throw new TypeError("Durable PostgreSQL password configuration is invalid.");
  }
  return async () => {
    throw new Error(
      "PostgreSQL password authentication requires an explicitly configured password.",
    );
  };
}

function validateDurablePoolConfig(
  poolConfig: PoolConfig | undefined,
): NormalizedDurablePoolConfig {
  if (
    typeof poolConfig !== "object"
    || poolConfig === null
    || Array.isArray(poolConfig)
  ) {
    throw new TypeError(
      "Durable PostgreSQL configuration must specify a connection string or host, database, and user.",
    );
  }

  const configuredPort = poolConfig.port === undefined
    ? undefined
    : validatePostgresPort(poolConfig.port);
  for (const field of ["host", "database", "user"] as const) {
    const value = poolConfig[field];
    if (value !== undefined && !isNonBlankString(value)) {
      throw new TypeError(
        "Durable PostgreSQL connection fields must be non-empty strings.",
      );
    }
  }
  if (
    poolConfig.ssl !== undefined
    && typeof poolConfig.ssl !== "boolean"
    && (typeof poolConfig.ssl !== "object" || poolConfig.ssl === null)
  ) {
    throw new TypeError("Durable PostgreSQL SSL configuration is invalid.");
  }
  assertSupportedDurableSslOptions(poolConfig.ssl);
  if (
    poolConfig.sslnegotiation !== undefined
    && poolConfig.sslnegotiation !== "postgres"
    && poolConfig.sslnegotiation !== "direct"
  ) {
    throw new TypeError("Durable PostgreSQL SSL configuration is invalid.");
  }
  assertDurablePoolOptionsSupported(poolConfig);

  if (poolConfig.connectionString !== undefined) {
    if (
      typeof poolConfig.connectionString !== "string"
      || poolConfig.connectionString.trim().length === 0
    ) {
      throw new TypeError(
        "Durable PostgreSQL connection string must not be empty.",
      );
    }

    const connectionString = poolConfig.connectionString.trim();
    let parsedUri: URL | undefined;
    if (!connectionString.startsWith("/")) {
      try {
        parsedUri = new URL(connectionString);
      } catch {
        throw new TypeError(
          "Durable PostgreSQL connection string must be a valid PostgreSQL URI.",
        );
      }
      if (
        parsedUri.protocol !== "postgres:"
        && parsedUri.protocol !== "postgresql:"
      ) {
        throw new TypeError(
          "Durable PostgreSQL connection string must use the postgres or postgresql scheme.",
        );
      }

      assertConsistentUriConnectionComponents(parsedUri);
    }

    let parsedConnectionConfig: PoolConfig;
    try {
      parsedConnectionConfig = parseIntoClientConfig(connectionString);
    } catch {
      throw new TypeError(
        "Durable PostgreSQL connection string is not a valid connection configuration.",
      );
    }
    assertDurablePoolOptionsSupported(poolConfig, parsedConnectionConfig);
    assertSupportedDurableSslOptions(parsedConnectionConfig.ssl);

    const parsedHost = isNonBlankString(parsedConnectionConfig.host)
      ? parsedConnectionConfig.host
      : undefined;
    const queryDatabase = getUriQueryValue(parsedUri, "database");
    const parsedDatabase = isNonBlankString(parsedConnectionConfig.database)
      ? parsedConnectionConfig.database
      : isNonBlankString(queryDatabase)
        ? queryDatabase
        : undefined;
    const parsedUser = isNonBlankString(parsedConnectionConfig.user)
      ? parsedConnectionConfig.user
      : undefined;
    const parsedPort = parsedConnectionConfig.port === undefined
      ? undefined
      : validatePostgresPort(parsedConnectionConfig.port);
    const parsedPassword =
      typeof parsedConnectionConfig.password === "string"
        && parsedConnectionConfig.password.length > 0
        ? parsedConnectionConfig.password
        : undefined;
    const parsedSslNegotiation = parsedConnectionConfig.sslnegotiation;
    if (
      parsedSslNegotiation !== undefined
      && poolConfig.sslnegotiation !== undefined
      && parsedSslNegotiation !== poolConfig.sslnegotiation
    ) {
      return conflictingConnectionSettings();
    }

    if (
      parsedHost !== undefined
      && poolConfig.host !== undefined
      && parsedHost.toLowerCase() !== poolConfig.host.toLowerCase()
    ) {
      return conflictingConnectionSettings();
    }
    if (
      parsedDatabase !== undefined
      && poolConfig.database !== undefined
      && parsedDatabase !== poolConfig.database
    ) {
      return conflictingConnectionSettings();
    }
    if (
      parsedUser !== undefined
      && poolConfig.user !== undefined
      && parsedUser !== poolConfig.user
    ) {
      return conflictingConnectionSettings();
    }
    if (
      parsedPort !== undefined
      && configuredPort !== undefined
      && parsedPort !== configuredPort
    ) {
      return conflictingConnectionSettings();
    }
    if (
      parsedPassword !== undefined
      && poolConfig.password !== undefined
      && (
        typeof poolConfig.password !== "string"
        || parsedPassword !== poolConfig.password
      )
    ) {
      return conflictingConnectionSettings();
    }

    const parsedSslMode = Reflect.get(parsedConnectionConfig, "sslmode");
    const uriSslMode = typeof parsedSslMode === "string"
      ? parsedSslMode
      : getUriQueryValue(parsedUri, "sslmode");
    if (
      uriSslMode !== undefined
      && !["disable", "prefer", "require", "verify-ca", "verify-full", "no-verify"].includes(
        uriSslMode.trim().toLowerCase(),
      )
    ) {
      throw new TypeError("Durable PostgreSQL SSL configuration is invalid.");
    }

    const uriSsl = normalizeUriSsl(parsedConnectionConfig.ssl, parsedUri);
    const ssl = mergeSslSettings(uriSsl, poolConfig.ssl);
    assertSupportedDurableSslOptions(ssl);

    const host = isNonBlankString(parsedConnectionConfig.host)
      ? parsedConnectionConfig.host
      : poolConfig.host;
    const database = isNonBlankString(parsedConnectionConfig.database)
      ? parsedConnectionConfig.database
      : poolConfig.database;
    const user = isNonBlankString(parsedConnectionConfig.user)
      ? parsedConnectionConfig.user
      : poolConfig.user;
    if (
      !isNonBlankString(host)
      || !isNonBlankString(database)
      || !isNonBlankString(user)
    ) {
      throw new TypeError(
        "Durable PostgreSQL connection must specify host, database, and user explicitly.",
      );
    }

    const port = parsedPort ?? configuredPort ?? DEFAULT_POSTGRES_PORT;
    const password =
      parsedPassword !== undefined
        ? parsedPassword
        : poolConfig.password;
    const explicitDriverConfig = poolConfig as PoolConfig & {
      readonly binary?: unknown;
      readonly replication?: unknown;
    };
    const parsedBinary = Reflect.get(parsedConnectionConfig, "binary");
    const explicitBinary = explicitDriverConfig.binary;
    if (
      (parsedBinary !== undefined && typeof parsedBinary !== "boolean")
      || (explicitBinary !== undefined && typeof explicitBinary !== "boolean")
    ) {
      throw new TypeError("Durable PostgreSQL binary configuration is invalid.");
    }
    const parsedReplication = Reflect.get(parsedConnectionConfig, "replication");
    const replication = normalizeReplicationSetting(
      parsedReplication,
      explicitDriverConfig.replication,
    );
    const binary = explicitBinary ?? parsedBinary ?? false;
    const options = poolConfig.options || parsedConnectionConfig.options
      || EMPTY_POSTGRES_OPTIONS;
    const clientEncoding = poolConfig.client_encoding
      || parsedConnectionConfig.client_encoding
      || "UTF8";
    const applicationName = poolConfig.application_name
      || parsedConnectionConfig.application_name
      || DEFAULT_POSTGRES_APPLICATION_NAME;
    const remoteSsl = isLoopbackHost(host)
      ? cloneSslSettings(ssl) ?? false
      : normalizeRemoteSsl(ssl, uriSslMode);

    const normalizedConfig: NormalizedDurablePoolConfig = {
      ...poolConfig,
      ...parsedConnectionConfig,
      connectionString: undefined,
      host,
      database,
      user,
      port,
      password: explicitPasswordProvider(password),
      ssl: remoteSsl,
      sslnegotiation:
        parsedSslNegotiation
        ?? poolConfig.sslnegotiation
        ?? "postgres",
      connectionTimeoutMillis: poolConfig.connectionTimeoutMillis ?? 0,
      options,
      client_encoding: clientEncoding,
      application_name: applicationName,
      binary,
      replication,
      Client: DurablePostgresClient,
    };
    assertSupportedDurableSslOptions(normalizedConfig.ssl);
    return normalizedConfig;
  }

  if (
    !isNonBlankString(poolConfig.host)
    || !isNonBlankString(poolConfig.database)
    || !isNonBlankString(poolConfig.user)
  ) {
    throw new TypeError(
      "Durable PostgreSQL configuration must specify host, database, and user explicitly.",
    );
  }

  const explicitDriverConfig = poolConfig as PoolConfig & {
    readonly binary?: unknown;
    readonly replication?: unknown;
  };
  if (
    explicitDriverConfig.binary !== undefined
    && typeof explicitDriverConfig.binary !== "boolean"
  ) {
    throw new TypeError("Durable PostgreSQL binary configuration is invalid.");
  }
  const replication = normalizeReplicationSetting(
    undefined,
    explicitDriverConfig.replication,
  );
  const options = poolConfig.options || EMPTY_POSTGRES_OPTIONS;
  const clientEncoding = poolConfig.client_encoding || "UTF8";
  const applicationName =
    poolConfig.application_name || DEFAULT_POSTGRES_APPLICATION_NAME;
  const host = poolConfig.host;

  const normalizedConfig: NormalizedDurablePoolConfig = {
    ...poolConfig,
    port: configuredPort ?? DEFAULT_POSTGRES_PORT,
    password: explicitPasswordProvider(poolConfig.password),
    ssl: isLoopbackHost(host)
      ? cloneSslSettings(poolConfig.ssl) ?? false
      : normalizeRemoteSsl(poolConfig.ssl, undefined),
    sslnegotiation: poolConfig.sslnegotiation ?? "postgres",
    connectionTimeoutMillis: poolConfig.connectionTimeoutMillis ?? 0,
    options,
    client_encoding: clientEncoding,
    application_name: applicationName,
    binary: explicitDriverConfig.binary ?? false,
    replication,
    Client: DurablePostgresClient,
  };
  assertSupportedDurableSslOptions(normalizedConfig.ssl);
  return normalizedConfig;
}

export async function createDurableBackendServer(
  config: BackendConfig,
  options: DurableBackendServerOptions,
): Promise<BackendServer> {
  let phase: DurableStartupFailurePhase = "configuration";
  let runtime: DurableRoomRuntime | undefined;
  let poolErrorObserved = false;
  let closeDurableServer: (() => Promise<void>) | undefined;
  try {
    try {
      assertJavaScriptPostgresClient();
    } catch {
      phase = "native_driver";
      throw new DurableBackendOperationError(phase);
    }

    const poolConfig = validateDurablePoolConfig(options?.poolConfig);
    phase = "runtime_construction";
    const roomService = options.roomService ?? new RoomService();
    const suppliedRuntimeDependencies = options.runtimeDependencies ?? {};
    const createPool = suppliedRuntimeDependencies.createPool ?? createPostgresPool;
    const activeRuntime = new DurableRoomRuntime(
      roomService,
      poolConfig,
      {
        ...suppliedRuntimeDependencies,
        createPool: async (config) => {
          const pool = await createPool(config);
          try {
            pool.on("error", () => {
              poolErrorObserved = true;
              logDurablePoolDiagnostic(
                "durable_postgres_pool_error",
                "idle_client_error",
              );
              if (closeDurableServer) {
                try {
                  void closeDurableServer().catch(() => {
                    logDurablePoolDiagnostic(
                      "durable_postgres_pool_shutdown_failed",
                      "sanitized_shutdown_error",
                    );
                  });
                } catch {
                  logDurablePoolDiagnostic(
                    "durable_postgres_pool_shutdown_failed",
                    "sanitized_shutdown_error",
                  );
                }
              }
            });
          } catch {
            try {
              await pool.end();
            } catch {
              // Preserve the generic initialization failure.
            }
            throw new Error("Durable PostgreSQL pool monitoring could not be installed.");
          }
          return pool;
        },
      },
    );
    runtime = activeRuntime;

    phase = "runtime_initialization";
    await activeRuntime.initialize();
    if (poolErrorObserved) {
      throw new Error("Durable PostgreSQL pool failed during initialization.");
    }
    phase = "room_recovery";
    const recoveryInput = options.recoveryInput ?? {
      now: new Date(),
      reconnectGracePeriodMs: config.reconnectGracePeriodMs,
    };
    const services = await activeRuntime.recover(recoveryInput);
    if (
      poolErrorObserved
      || !activeRuntime.isServingReady
      || !activeRuntime.isLeaseOwned
    ) {
      throw new Error("Durable room runtime did not become serving-ready.");
    }

    phase = "backend_construction";
    const server = buildBackendServer(
      config,
      roomService,
      new GuestProfileService(config.guestProfiles),
      services.commands,
      activeRuntime,
    );
    const removeLeaseLostListener = activeRuntime.onLeaseLost(() => {
      server.stopGameplayAdmission();
    });
    let closePromise: Promise<void> | undefined;
    const close = () => {
      if (closePromise) {
        return closePromise;
      }
      closePromise = server
        .closeWithRuntime(activeRuntime, removeLeaseLostListener)
        .catch(() => {
          throw new DurableBackendOperationError("shutdown");
        });
      return closePromise;
    };
    closeDurableServer = close;
    return {
      app: server.app,
      httpServer: server.httpServer,
      io: server.io,
      roomService: server.roomService,
      classicImpostorService: server.classicImpostorService,
      wordImpostorService: server.wordImpostorService,
      manhuntGameService: server.manhuntGameService,
      getReadiness: server.getReadiness,
      listen: async () => {
        try {
          return await server.listen();
        } catch {
          try {
            await close();
          } catch {
            throw new DurableBackendOperationError("listen_cleanup");
          }
          throw new DurableBackendOperationError("listen");
        }
      },
      close,
    };
  } catch (startupError) {
    const failurePhase = startupError instanceof DurableBackendOperationError
      ? startupError.phase
      : phase;
    if (runtime) {
      try {
        await runtime.close();
      } catch {
        throw new DurableBackendOperationError("startup_cleanup");
      }
    }
    throw new DurableBackendOperationError(failurePhase);
  }
}

interface InternalBackendServer extends BackendServer {
  stopGameplayAdmission(): void;
  closeWithRuntime(
    runtime: DurableRoomRuntime,
    removeLeaseLostListener: () => void,
  ): Promise<void>;
}

function buildBackendServer(
  config: BackendConfig,
  roomService: RoomService,
  guestProfileService: GuestProfileService,
  roomPersistenceCommands?: RoomPersistenceCommands,
  runtime?: DurableRoomRuntime,
): InternalBackendServer {
  let isListening = false;
  let isClosing = false;
  let getSocketHandlerDiagnostics = () => ({
    scheduledTimeouts: 0,
    pendingPostCommitSideEffects: 0,
  });
  const getReadiness = (): BackendReadinessResponse => {
    const runtimeDiagnostics = runtime?.getDiagnostics();
    const timeoutDiagnostics = getSocketHandlerDiagnostics();
    const servingReady = runtime?.isServingReady ?? false;
    return {
      processAlive: true,
      acceptingTraffic:
        isListening
        && !isClosing
        && (!runtime || (servingReady && runtime.isLeaseOwned)),
      durableRuntimeReadiness: runtime?.readiness ?? "disabled",
      durableRuntimeInitialized: runtime?.isResourceReady ?? false,
      databaseLeaseOwned: runtime ? runtime.isLeaseOwned : null,
      waitingRoomRecoveryCompleted: servingReady,
      shuttingDown: isClosing || runtime?.readiness === "draining",
      unresolved: {
        trackedReconciliations:
          runtimeDiagnostics?.roomReconciliation.trackedRooms ?? 0,
        exhaustedReconciliations:
          runtimeDiagnostics?.roomReconciliation.exhaustedRooms ?? 0,
        pendingExpirations:
          runtimeDiagnostics?.roomExpiration.pendingCandidates ?? 0,
        pendingExpirationCleanup:
          runtimeDiagnostics?.roomExpiration.pendingLocalCleanup ?? 0,
        scheduledReconnectTimeouts: timeoutDiagnostics.scheduledTimeouts,
        pendingTimeoutSideEffects:
          timeoutDiagnostics.pendingPostCommitSideEffects,
      },
    };
  };
  const app = createApp(config, roomService, guestProfileService, getReadiness);
  const httpServer = createServer(app);
  const io = new Server<
    ClientToServerEvents,
    ServerToClientEvents,
    InterServerEvents,
    SocketData
  >(httpServer, {
    cors: {
      origin: (origin, callback) => {
        const allowed = isOriginAllowed(origin, config.allowedOrigins);
        callback(allowed ? null : new Error("Origin is not allowed."), allowed);
      },
      methods: ["GET", "POST"],
    },
    maxHttpBufferSize: 64 * 1024,
    allowRequest: (request, callback) => {
      const origin = request.headers.origin;
      const originAllowed = isOriginAllowed(origin, config.allowedOrigins);
      const clientIpAllowed =
        getClientIp(
          request.headers,
          request.socket.remoteAddress,
          config.clientIpMode,
          config.trustProxyHops,
        ) !== undefined;
      const transportAllowed =
        !config.requireHttps ||
        isSecureTransport(
          request,
          config.clientIpMode,
          config.trustProxyHops,
        );
      callback(null, originAllowed && clientIpAllowed && transportAllowed);
    },
  });
  const classicImpostorService = new ClassicImpostorService(roomService, {
    gameStarted: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.GAME_STARTED, payload),
    roomUpdated: (room) => io.to(room.code).emit(ROOM_EVENTS.UPDATE, { room }),
    stateUpdated: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.STATE_UPDATE, payload),
    discussionStarted: (roomCode, payload) =>
      io.to(roomCode).emit(IMPOSTOR_EVENTS.DISCUSSION, payload),
    voteResults: (roomCode, payload) =>
      io.to(roomCode).emit(IMPOSTOR_EVENTS.VOTE_RESULTS, payload),
    gameEnded: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.GAME_ENDED, payload),
    rolesRevealed: (roomCode, payload) =>
      io.to(roomCode).emit(IMPOSTOR_EVENTS.REVEAL, payload),
  }, undefined, roomPersistenceCommands);
  const wordImpostorService = new WordImpostorService(roomService, {
    gameStarted: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.GAME_STARTED, payload),
    roomUpdated: (room) => io.to(room.code).emit(ROOM_EVENTS.UPDATE, { room }),
    stateUpdated: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.STATE_UPDATE, payload),
    discussionStarted: (roomCode, payload) =>
      io.to(roomCode).emit(WORD_IMPOSTOR_EVENTS.DISCUSSION, payload),
    voteResults: (roomCode, payload) =>
      io.to(roomCode).emit(WORD_IMPOSTOR_EVENTS.VOTE_RESULTS, payload),
    gameEnded: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.GAME_ENDED, payload),
    rolesRevealed: (roomCode, payload) =>
      io.to(roomCode).emit(WORD_IMPOSTOR_EVENTS.REVEAL, payload),
  }, undefined, roomPersistenceCommands);
  const manhuntGameService = new ManhuntGameService(roomService, {
    gameStarted: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.GAME_STARTED, payload),
    roomUpdated: (room) => io.to(room.code).emit(ROOM_EVENTS.UPDATE, { room }),
    stateUpdated: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.STATE_UPDATE, payload),
    settingsUpdated: (roomCode, payload) =>
      io.to(roomCode).emit(MANHUNT_EVENTS.SETTINGS_UPDATE, payload),
    boundaryUpdated: (roomCode, payload) => {
      const room = roomService.getPublicRoom(roomCode);
      if (!room || payload.roomCode !== roomCode) {
        return;
      }
      for (const player of room.players) {
        const socketId = roomService.getSocketIdForPlayer(
          roomCode,
          player.id,
        );
        if (socketId) {
          io.to(socketId).emit(MANHUNT_EVENTS.BOUNDARY_UPDATE, {
            roomCode,
            boundary:
              manhuntGameService.getBoundaryForPlayer(roomCode, player.id) ??
              null,
          });
        }
      }
    },
    teamAssignment: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_team_assignment_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (!socketId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_team_assignment_socket_missing",
            roomCode,
            playerId,
          }),
        );
        return;
      }
      io.to(socketId).emit(MANHUNT_EVENTS.TEAM_ASSIGNMENT, payload);
      io.to(socketId).emit(MANHUNT_EVENTS.BOUNDARY_UPDATE, {
        roomCode,
        boundary:
          manhuntGameService.getBoundaryForPlayer(roomCode, playerId) ?? null,
      });
    },
    readyUpdated: (roomCode, payload) =>
      io.to(roomCode).emit(MANHUNT_EVENTS.READY_UPDATE, payload),
    locationFlashed: (roomCode, playerId, payload) => {
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.LOCATION_FLASH, payload);
      }
    },
    missionAssignment: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_mission_assignment_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.MISSION_ASSIGNMENT, payload);
      }
    },
    missionReveal: (roomCode, playerIds, payload) => {
      for (const playerId of playerIds) {
        const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
        if (socketId) {
          io.to(socketId).emit(MANHUNT_EVENTS.MISSION_REVEAL, payload);
        }
      }
    },
    freezeWarning: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_freeze_warning_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.FREEZE_WARNING, payload);
      }
    },
    playerFrozen: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_frozen_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.PLAYER_FROZEN, payload);
      }
    },
    playerFreezeEnded: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_freeze_end_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.PLAYER_FREEZE_ENDED, payload);
      }
    },
    footstepsState: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_footsteps_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.FOOTSTEPS_STATE, payload);
      }
    },
    smokeBombState: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_smoke_bomb_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.SMOKE_BOMB_STATE, payload);
      }
    },
    ghostState: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_ghost_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.GHOST_STATE, payload);
      }
    },
    freezeDecoyState: (roomCode, playerId, payload) => {
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.FREEZE_DECOY_STATE, payload);
      }
    },
    freezeDecoyUsageState: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_freeze_decoy_usage_identity_mismatch",
            roomCode,
            playerId,
            payloadPlayerId: payload.playerId,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(
          MANHUNT_EVENTS.FREEZE_DECOY_USAGE_STATE,
          payload,
        );
      }
    },
    lateGameClueState: (roomCode, playerId, payload) => {
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.LATE_GAME_CLUE_STATE, payload);
      }
    },
    lateGameWarningState: (roomCode, playerId, payload) => {
      if (payload.playerId !== playerId) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "manhunt_late_game_warning_identity_mismatch",
            roomCode,
          }),
        );
        return;
      }
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.LATE_GAME_WARNING_STATE, payload);
      }
    },
    playerCaught: (roomCode, payload) =>
      io.to(roomCode).emit(MANHUNT_EVENTS.PLAYER_CAUGHT, payload),
    catchConfirmationRequested: (roomCode, playerId, payload) => {
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(
          MANHUNT_EVENTS.CATCH_CONFIRMATION_REQUEST,
          payload,
        );
      }
    },
    catchRequestStatus: (roomCode, playerId, payload) => {
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.CATCH_REQUEST_STATUS, payload);
      }
    },
    catchConfirmed: (roomCode, payload) =>
      io.to(roomCode).emit(MANHUNT_EVENTS.CATCH_CONFIRMED, payload),
    proximityAlert: (roomCode, playerId, payload) => {
      const socketId = roomService.getSocketIdForPlayer(roomCode, playerId);
      if (socketId) {
        io.to(socketId).emit(MANHUNT_EVENTS.PROXIMITY_ALERT, payload);
      }
    },
    gameEnded: (roomCode, payload) =>
      io.to(roomCode).emit(GAME_EVENTS.GAME_ENDED, payload),
    countdownUpdated: (roomCode, payload) =>
      io.to(roomCode).emit(MANHUNT_EVENTS.COUNTDOWN, payload),
    countdownCancelled: (roomCode, payload) =>
      io.to(roomCode).emit(MANHUNT_EVENTS.COUNTDOWN_CANCELLED, payload),
  },
  undefined,
  undefined,
  config.manhuntFreezeRangeMeters,
  config.manhuntGhostUsesPerGame,
  undefined,
  config.lateGameExposureDurations ?? undefined,
  undefined,
  roomPersistenceCommands);
  let socketHandlers: ReturnType<typeof attachRoomSocketHandlers>;
  try {
    socketHandlers = attachRoomSocketHandlers(
      io,
      roomService,
      classicImpostorService,
      wordImpostorService,
      manhuntGameService,
      {
        reconnectGracePeriodMs: config.reconnectGracePeriodMs,
        nodeEnv: config.nodeEnv,
        clientIpMode: config.clientIpMode,
        trustProxyHops: config.trustProxyHops,
        roomPersistenceCommands,
        isServingReady: runtime
          ? () => runtime.isServingReady && runtime.isLeaseOwned
          : undefined,
      },
    );
  } catch (startupError) {
    const cleanupErrors: unknown[] = [];
    for (const stop of [
      () => classicImpostorService.close(),
      () => wordImpostorService.close(),
      () => manhuntGameService.shutdown(),
    ]) {
      try {
        stop();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
    try {
      io.close(() => {});
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(
        [startupError, ...cleanupErrors],
        "Backend setup failed and partial server cleanup was incomplete.",
        { cause: startupError },
      );
    }
    throw startupError;
  }
  getSocketHandlerDiagnostics = socketHandlers.getDiagnostics;

  let closeCorePromise: Promise<void> | undefined;
  let closeWithRuntimePromise: Promise<void> | undefined;
  let gamesStopped = false;
  const stopGameplayAdmission = () => {
    if (isClosing) {
      return;
    }
    isClosing = true;
    isListening = false;
    const errors: unknown[] = [];
    try {
      socketHandlers.close();
    } catch (error) {
      errors.push(error);
    }
    try {
      io.disconnectSockets(true);
    } catch (error) {
      errors.push(error);
    }
    if (!gamesStopped) {
      gamesStopped = true;
      for (const stop of [
        () => classicImpostorService.close(),
        () => wordImpostorService.close(),
        () => manhuntGameService.shutdown(),
      ]) {
        try {
          stop();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        "Backend gameplay admission could not be stopped cleanly.",
      );
    }
  };
  const closeCore = (): Promise<void> => {
    if (closeCorePromise) {
      return closeCorePromise;
    }
    closeCorePromise = (async () => {
      const errors: unknown[] = [];
      try {
        stopGameplayAdmission();
      } catch (error) {
        errors.push(error);
      }
      try {
        await new Promise<void>((resolve) => io.close(() => resolve()));
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Backend server shutdown failed.");
      }
    })();
    return closeCorePromise;
  };
  const closeWithRuntime = (
    ownedRuntime: DurableRoomRuntime,
    removeLeaseLostListener: () => void,
  ): Promise<void> => {
    if (closeWithRuntimePromise) {
      return closeWithRuntimePromise;
    }
    closeWithRuntimePromise = (async () => {
      const errors: unknown[] = [];
      try {
        await closeCore();
      } catch (error) {
        errors.push(error);
      }
      removeLeaseLostListener();
      try {
        await ownedRuntime.close();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          "Durable backend shutdown failed.",
          { cause: errors[0] },
        );
      }
    })();
    return closeWithRuntimePromise;
  };
  let listenPromise: Promise<AddressInfo> | undefined;

  return {
    app,
    httpServer,
    io,
    roomService,
    classicImpostorService,
    wordImpostorService,
    manhuntGameService,
    getReadiness,
    stopGameplayAdmission,
    closeWithRuntime,
    listen: () => {
      if (isClosing) {
        return Promise.reject(new Error("Backend server is shutting down."));
      }
      if (listenPromise) {
        return listenPromise;
      }
      listenPromise = new Promise<AddressInfo>((resolve, reject) => {
        const handleError = (error: Error) => {
          httpServer.off("error", handleError);
          listenPromise = undefined;
          reject(error);
        };
        httpServer.once("error", handleError);
        httpServer.listen(config.port, "0.0.0.0", () => {
          httpServer.off("error", handleError);
          const address = httpServer.address();
          if (!address || typeof address === "string") {
            listenPromise = undefined;
            reject(new Error("HTTP server did not bind to a TCP address."));
            return;
          }
          isListening = true;
          resolve(address);
        });
      });
      return listenPromise;
    },
    close: closeCore,
  };
}
