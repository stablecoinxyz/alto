import { AwsClient } from "aws4fetch"
import { secp256k1 } from "@noble/curves/secp256k1"
import {
    type Account,
    type Address,
    type Hex,
    type TransactionSerializable,
    getAddress,
    keccak256,
    serializeTransaction,
} from "viem"
import { toAccount } from "viem/accounts"

const SPKI_SECP256K1_PREFIX = "3056301006072a8648ce3d020106052b8104000a034200"
const KEY_ID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const ALTO_KMS_ENV = [
    "ALTO_KMS_ACCESS_KEY_ID",
    "ALTO_KMS_SECRET_ACCESS_KEY",
    "ALTO_KMS_REGION",
    "ALTO_EXECUTOR_KMS_KEY_ID",
    "ALTO_EXECUTOR_ADDRESS",
    "ALTO_UTILITY_KMS_KEY_ID",
    "ALTO_UTILITY_ADDRESS"
] as const

export interface AltoKms {
    sign(keyId: string, digest: Uint8Array): Promise<Uint8Array>
    getPublicKey(
        keyId: string
    ): Promise<{ spki: Uint8Array; keySpec: string; keyUsage: string }>
}

export function altoKmsMode(env: NodeJS.ProcessEnv = process.env): boolean {
    return ALTO_KMS_ENV.some((name) => Boolean(env[name]?.trim()))
}

function requireEnv(env: NodeJS.ProcessEnv, name: (typeof ALTO_KMS_ENV)[number]): string {
    const value = env[name]?.trim()
    if (!value) {
        throw new Error(`Alto KMS mode is missing ${name}`)
    }
    return value
}

export function assertAltoKeyId(keyId: string): void {
    if (
        keyId.startsWith("alias/") ||
        keyId.startsWith("arn:") ||
        !KEY_ID.test(keyId)
    ) {
        throw new Error(
            "Alto KMS key id must be the raw key id, not an alias or ARN"
        )
    }
}

export function addressFromSpki(spki: Uint8Array): Address {
    const hex = Buffer.from(spki).toString("hex")
    if (spki.length !== 88 || !hex.startsWith(SPKI_SECP256K1_PREFIX)) {
        throw new Error("Alto KMS public key is not secp256k1")
    }
    const point = spki.subarray(23)
    if (point[0] !== 0x04) {
        throw new Error("Alto KMS public key must be uncompressed")
    }
    secp256k1.ProjectivePoint.fromHex(point)
    const hash = keccak256(`0x${Buffer.from(point.subarray(1)).toString("hex")}`)
    return getAddress(`0x${hash.slice(-40)}`)
}

function derToSignature(
    der: Uint8Array,
    digest: Hex,
    expected: Address
): { r: Hex; s: Hex; yParity: 0 | 1 } {
    let normalized: ReturnType<typeof secp256k1.Signature.fromDER>
    try {
        normalized = secp256k1.Signature.fromDER(Buffer.from(der).toString("hex")).normalizeS()
    } catch (err) {
        throw new Error(
            err instanceof Error
                ? `Alto KMS signature was not usable: ${err.message}`
                : "Alto KMS signature was not usable"
        )
    }
    const r = `0x${normalized.r.toString(16).padStart(64, "0")}` as Hex
    const s = `0x${normalized.s.toString(16).padStart(64, "0")}` as Hex
    for (const yParity of [0, 1] as const) {
        const recovered = secp256k1.Signature.fromCompact(
            `${r.slice(2)}${s.slice(2)}`
        )
            .addRecoveryBit(yParity)
            .recoverPublicKey(digest.slice(2))
            .toRawBytes(false)
        const got = addressFromRaw(recovered)
        if (got === getAddress(expected)) {
            return { r, s, yParity }
        }
    }
    throw new Error("Alto KMS signature does not recover to the expected address")
}

function addressFromRaw(uncompressed: Uint8Array): Address {
    const body = uncompressed[0] === 0x04 ? uncompressed.subarray(1) : uncompressed
    const hash = keccak256(`0x${Buffer.from(body).toString("hex")}`)
    return getAddress(`0x${hash.slice(-40)}`)
}

export function kmsViemAccount(
    kms: AltoKms,
    keyId: string,
    address: Address
): Account {
    const expected = getAddress(address)
    const signTransaction = (async (
        transaction: TransactionSerializable,
        options?: { serializer?: typeof serializeTransaction }
    ) => {
            const serializer = options?.serializer
            if (transaction.chainId == null || transaction.chainId === 0) {
                throw new Error(
                    "Alto KMS account refuses a transaction without chainId"
                )
            }
            const serialize = serializer ?? serializeTransaction
            const unsigned = await serialize(
                transaction as TransactionSerializable
            )
            if (!unsigned.startsWith("0x")) {
                throw new Error("Alto KMS serializer did not return a transaction")
            }
            const hash = keccak256(unsigned)
            let der: Uint8Array
            try {
                const digest = Buffer.from(hash.slice(2), "hex")
                der = await kms.sign(keyId, new Uint8Array(digest))
            } catch (err) {
                throw new Error(
                    err instanceof Error
                        ? `Alto KMS sign failed: ${err.message}`
                        : "Alto KMS sign failed"
                )
            }
            const signature = derToSignature(der, hash, expected)
            const signed = await serialize(
                transaction as TransactionSerializable,
                transaction.type === "legacy"
                    ? {
                          ...signature,
                          v:
                              BigInt(transaction.chainId) * 2n +
                              35n +
                              BigInt(signature.yParity)
                      }
                    : signature
            )
            const prefix =
                transaction.type === "eip7702"
                    ? "0x04"
                    : transaction.type === "eip1559"
                      ? "0x02"
                      : transaction.type === "eip2930"
                        ? "0x01"
                        : null
            if (prefix && !signed.startsWith(prefix)) {
                throw new Error(
                    `Alto KMS signer did not produce a ${transaction.type} transaction`
                )
            }
            return signed
    }) as NonNullable<Account["signTransaction"]>
    return toAccount({
        address: expected,
        signTransaction,
        async signMessage() {
            throw new Error("Alto KMS account does not sign messages")
        },
        async signTypedData() {
            throw new Error("Alto KMS account does not sign typed data")
        }
    })
}

function splitList(value: string): string[] {
    return value.split(",").map((part) => part.trim()).filter(Boolean)
}

export async function kmsAccountsFromEnv(
    env: NodeJS.ProcessEnv,
    kms: AltoKms
): Promise<{ executors: Account[]; utility: Account }> {
    return kmsAccountsFromParts(kms, {
        executorKmsKeyId: requireEnv(env, "ALTO_EXECUTOR_KMS_KEY_ID"),
        executorAddress: requireEnv(env, "ALTO_EXECUTOR_ADDRESS"),
        utilityKmsKeyId: requireEnv(env, "ALTO_UTILITY_KMS_KEY_ID"),
        utilityAddress: requireEnv(env, "ALTO_UTILITY_ADDRESS")
    })
}

export async function kmsAccountsFromParts(
    kms: AltoKms,
    parts: {
        executorKmsKeyId: string
        executorAddress: string
        utilityKmsKeyId: string
        utilityAddress: string
    }
): Promise<{ executors: Account[]; utility: Account }> {
    const executorIds = splitList(parts.executorKmsKeyId)
    const executorAddresses = splitList(parts.executorAddress)
    const utilityId = parts.utilityKmsKeyId.trim()
    const utilityAddress = getAddress(parts.utilityAddress)
    if (executorIds.length === 0 || executorIds.length !== executorAddresses.length) {
        throw new Error("Alto executor KMS key ids and addresses must pair up")
    }
    const ids = [...executorIds, utilityId]
    if (new Set(ids).size !== ids.length) {
        throw new Error("Alto KMS key ids must be distinct")
    }
    for (const id of ids) assertAltoKeyId(id)
    const executors: Account[] = []
    for (let i = 0; i < executorIds.length; i++) {
        const address = getAddress(executorAddresses[i])
        await assertKeyMatches(kms, executorIds[i], address)
        executors.push(kmsViemAccount(kms, executorIds[i], address))
    }
    if (executorAddresses.map((a) => getAddress(a)).includes(utilityAddress)) {
        throw new Error("Alto utility address must not equal an executor address")
    }
    await assertKeyMatches(kms, utilityId, utilityAddress)
    return {
        executors,
        utility: kmsViemAccount(kms, utilityId, utilityAddress)
    }
}

async function assertKeyMatches(
    kms: AltoKms,
    keyId: string,
    address: Address
): Promise<void> {
    const pub = await kms.getPublicKey(keyId)
    if (pub.keySpec !== "ECC_SECG_P256K1" || pub.keyUsage !== "SIGN_VERIFY") {
        throw new Error(
            `Alto KMS key ${keyId} must be ECC_SECG_P256K1 SIGN_VERIFY`
        )
    }
    const got = addressFromSpki(pub.spki)
    if (got !== address) {
        throw new Error(
            `Alto KMS key ${keyId} address ${got} does not match ${address}`
        )
    }
}

export function createAltoKms(env: NodeJS.ProcessEnv): AltoKms {
    const accessKeyId = requireEnv(env, "ALTO_KMS_ACCESS_KEY_ID")
    const secretAccessKey = requireEnv(env, "ALTO_KMS_SECRET_ACCESS_KEY")
    const region = requireEnv(env, "ALTO_KMS_REGION")
    const aws = new AwsClient({ accessKeyId, secretAccessKey, region, service: "kms" })
    const endpoint = `https://kms.${region}.amazonaws.com/`

    async function call<T>(action: string, body: Record<string, unknown>): Promise<T> {
        const signed = await aws.sign(endpoint, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-amz-json-1.1",
                "X-Amz-Target": `TrentService.${action}`
            },
            body: JSON.stringify(body)
        })
        const res = await fetch(signed, { signal: AbortSignal.timeout(10_000) })
        const text = await res.text()
        if (!res.ok) {
            let errType = ""
            try {
                const parsed = JSON.parse(text) as { __type?: unknown }
                if (typeof parsed.__type === "string") errType = parsed.__type
            } catch {
                // ignore body
            }
            throw new Error(
                `Alto KMS ${action} failed: HTTP ${res.status}${errType ? ` ${errType}` : ""}`
            )
        }
        return JSON.parse(text) as T
    }

    return {
        async sign(keyId, digest) {
            if (digest.length !== 32) {
                throw new Error("Alto KMS Sign requires a 32-byte digest")
            }
            const res = await call<{ Signature?: string }>("Sign", {
                KeyId: keyId,
                Message: Buffer.from(digest).toString("base64"),
                MessageType: "DIGEST",
                SigningAlgorithm: "ECDSA_SHA_256"
            })
            if (!res.Signature) throw new Error("Alto KMS Sign returned no signature")
            return Uint8Array.from(Buffer.from(res.Signature, "base64"))
        },
        async getPublicKey(keyId) {
            const res = await call<{
                PublicKey?: string
                KeySpec?: string
                KeyUsage?: string
            }>("GetPublicKey", { KeyId: keyId })
            if (!res.PublicKey) throw new Error("Alto KMS GetPublicKey returned no public key")
            return {
                spki: Uint8Array.from(Buffer.from(res.PublicKey, "base64")),
                keySpec: res.KeySpec ?? "",
                keyUsage: res.KeyUsage ?? ""
            }
        }
    }
}

function filled(value: string | undefined): string | undefined {
    const trimmed = value?.trim()
    return trimmed ? trimmed : undefined
}

export async function applyAltoKmsWallets(
    args: {
        executorPrivateKeys?: Account[]
        utilityPrivateKey?: Account
        executorKmsKeyId?: string
        executorAddress?: string
        utilityKmsKeyId?: string
        utilityAddress?: string
    },
    env: NodeJS.ProcessEnv = process.env,
    createKms: (env: NodeJS.ProcessEnv) => AltoKms = createAltoKms
): Promise<void> {
    const executorKmsKeyId = filled(args.executorKmsKeyId)
    const executorAddress = filled(args.executorAddress)
    const utilityKmsKeyId = filled(args.utilityKmsKeyId)
    const utilityAddress = filled(args.utilityAddress)
    const accessKeyId = filled(env.ALTO_KMS_ACCESS_KEY_ID)
    const secret = filled(env.ALTO_KMS_SECRET_ACCESS_KEY)
    const region = filled(env.ALTO_KMS_REGION)
    const kmsOn = Boolean(
        executorKmsKeyId ||
            executorAddress ||
            utilityKmsKeyId ||
            utilityAddress ||
            accessKeyId ||
            secret ||
            region
    )
    if (!kmsOn) {
        if (!args.executorPrivateKeys?.length) {
            throw new Error("Alto requires executor private keys or KMS wallets")
        }
        return
    }
    if (args.executorPrivateKeys?.length || args.utilityPrivateKey) {
        throw new Error(
            "Alto KMS mode does not fall back to private keys. Remove ALTO_EXECUTOR_PRIVATE_KEYS and ALTO_UTILITY_PRIVATE_KEY."
        )
    }
    if (
        !executorKmsKeyId ||
        !executorAddress ||
        !utilityKmsKeyId ||
        !utilityAddress ||
        !accessKeyId ||
        !secret ||
        !region
    ) {
        throw new Error("Alto KMS mode is missing a required setting")
    }
    const wallets = await kmsAccountsFromParts(createKms(env), {
        executorKmsKeyId,
        executorAddress,
        utilityKmsKeyId,
        utilityAddress
    })
    args.executorPrivateKeys = wallets.executors
    args.utilityPrivateKey = wallets.utility
}
