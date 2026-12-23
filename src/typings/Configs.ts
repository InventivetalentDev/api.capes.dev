import { ISingleHostConfig } from "influx";
import { Options as GitPullerOptions } from "express-git-puller"
import { CapeType } from "./CapeType";

interface MongoConfig {
    url?: string;
    user?: string;
    pass?: string;
    address?: string;
    port?: number;
    database?: string;

    // connection pool size, defaults to 10
    poolSize?: number;
}

interface ImageExpiryConfig {
    // days since a cape was last loaded after which its image expires, types without an entry never expire
    days: Partial<Record<CapeType, number>>;
    // images to delete per run, 0 only logs how many would be deleted
    deleteLimit: number;
}

interface SentryConfig {
    dsn?: string;
}

export interface CapesConfig {
    port: number;

    mongo: MongoConfig;
    cloudflare: {apiToken?: string;accountId?:string;accountHash?: string;};
    imageExpiry: ImageExpiryConfig;
    metrics: ISingleHostConfig;
    sentry: SentryConfig;
    puller?: GitPullerOptions & { endpoint: string; };
}

let config: CapesConfig | undefined;

export function getConfig(): CapesConfig {
    if (!config) {
        // treat empty variables (e.g. `INFLUX_HOST=` in .env) as unset
        const env: NodeJS.ProcessEnv = {};
        Object.keys(process.env).forEach(key => {
            if (process.env[key]) {
                env[key] = process.env[key];
            }
        });
        config = loadConfig(env);
    }
    return config;
}

function int(value: string | undefined): number | undefined {
    return value ? parseInt(value) : undefined;
}

// e.g. "minecraftcapes:90,labymod:180"
function expiryDays(value: string | undefined): ImageExpiryConfig["days"] {
    const days: ImageExpiryConfig["days"] = {};
    for (const entry of value ? value.split(",") : []) {
        const [type, typeDays, ...rest] = entry.trim().split(":");
        if (!Object.values(CapeType).includes(type as CapeType) || !/^[1-9]\d*$/.test(typeDays) || rest.length > 0) {
            throw new Error(`Invalid IMAGE_EXPIRY_DAYS entry "${ entry }"`);
        }
        days[type as CapeType] = parseInt(typeDays);
    }
    return days;
}

function expiryDeleteLimit(value: string | undefined): number {
    if (value && !/^\d+$/.test(value)) {
        throw new Error(`Invalid IMAGE_EXPIRY_DELETE_LIMIT "${ value }"`);
    }
    return int(value) || 0;
}

function loadConfig(env: NodeJS.ProcessEnv): CapesConfig {
    return {
        port: int(env.PORT) || 3026,
        mongo: {
            url: env.MONGO_URL,
            poolSize: int(env.MONGO_POOL_SIZE)
        },
        cloudflare: {
            accountId: env.CLOUDFLARE_ACCOUNT_ID,
            apiToken: env.CLOUDFLARE_API_TOKEN,
            accountHash: env.CLOUDFLARE_ACCOUNT_HASH
        },
        imageExpiry: {
            days: expiryDays(env.IMAGE_EXPIRY_DAYS),
            deleteLimit: expiryDeleteLimit(env.IMAGE_EXPIRY_DELETE_LIMIT)
        },
        // unset fields fall back to the influx client's defaults (http://127.0.0.1:8086)
        metrics: {
            host: env.INFLUX_HOST,
            port: int(env.INFLUX_PORT),
            protocol: env.INFLUX_PROTOCOL as ISingleHostConfig["protocol"],
            username: env.INFLUX_USERNAME,
            password: env.INFLUX_PASSWORD,
            database: env.INFLUX_DATABASE
        },
        sentry: {
            dsn: env.SENTRY_DSN
        }
    };
}
