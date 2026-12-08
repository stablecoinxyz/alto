import assert from "node:assert/strict"
import { secp256k1 } from "@noble/curves/secp256k1"
import { keccak256, recoverTransactionAddress, serializeTransaction } from "viem"
import {
    altoKmsMode,
    applyAltoKmsWallets,
    assertAltoKeyId,
    kmsViemAccount,
    type AltoKms
} from "./kmsAccount"

const SPKI_PREFIX = Buffer.from(
    "3056301006072a8648ce3d020106052b8104000a034200",
    "hex"
)
const KEY = "b7783fff-f118-45f3-a03d-26c81abb9a52"
const OTHER = "48b07a51-c056-429b-b6fa-389148a8b65c"

function wallet() {
    const priv = secp256k1.utils.randomPrivateKey()
    const pub = secp256k1.getPublicKey(priv, false)
    const spki = Buffer.concat([SPKI_PREFIX, Buffer.from(pub)])
    const hash = keccak256(`0x${Buffer.from(pub.subarray(1)).toString("hex")}`)
    const address = `0x${hash.slice(-40)}` as `0x${string}`
    return { priv, spki, address }
}

function fakeKms(wallets: Record<string, ReturnType<typeof wallet>>): AltoKms & { signCalls: number } {
    return {
        signCalls: 0,
        async getPublicKey(keyId) {
            const w = wallets[keyId]
            if (!w) throw new Error("unknown key")
            return { spki: w.spki, keySpec: "ECC_SECG_P256K1", keyUsage: "SIGN_VERIFY" }
        },
        async sign(keyId, digest) {
            this.signCalls += 1
            const w = wallets[keyId]
            if (!w) throw new Error("unknown key")
            const sig = secp256k1.sign(digest, w.priv)
            return Buffer.from(sig.toDERHex(), "hex")
        }
    }
}

const executor = wallet()
const utility = wallet()
const fullEnv: NodeJS.ProcessEnv = {
    ALTO_KMS_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLEEX",
    ALTO_KMS_SECRET_ACCESS_KEY: "not-a-real-secret",
    ALTO_KMS_REGION: "us-east-1",
    ALTO_EXECUTOR_KMS_KEY_ID: KEY,
    ALTO_EXECUTOR_ADDRESS: executor.address,
    ALTO_UTILITY_KMS_KEY_ID: OTHER,
    ALTO_UTILITY_ADDRESS: utility.address
}

async function main(): Promise<void> {
    assert.equal(altoKmsMode({}), false)
    assert.equal(altoKmsMode({ ALTO_KMS_REGION: "us-east-1" }), true)
    assert.throws(() => assertAltoKeyId("alias/foo"), /raw key id/)
    assert.throws(() => assertAltoKeyId(`arn:aws:kms:us-east-1:1:key/${KEY}`), /raw key id/)

    const kms = fakeKms({ [KEY]: executor, [OTHER]: utility })
    const creds = {
        ALTO_KMS_ACCESS_KEY_ID: fullEnv.ALTO_KMS_ACCESS_KEY_ID,
        ALTO_KMS_SECRET_ACCESS_KEY: fullEnv.ALTO_KMS_SECRET_ACCESS_KEY,
        ALTO_KMS_REGION: fullEnv.ALTO_KMS_REGION
    }
    const kmsArgs = {
        executorKmsKeyId: KEY,
        executorAddress: executor.address,
        utilityKmsKeyId: OTHER,
        utilityAddress: utility.address
    }
    let built = 0
    const factory = () => {
        built += 1
        return kms
    }
    await applyAltoKmsWallets(
        { executorPrivateKeys: [{ address: "0x0000000000000000000000000000000000000001" } as never] },
        {},
        factory
    )
    assert.equal(built, 0)

    await assert.rejects(
        applyAltoKmsWallets(
            {
                ...kmsArgs,
                executorPrivateKeys: [{ address: "0x0000000000000000000000000000000000000001" } as never]
            },
            creds,
            factory
        ),
        /does not fall back/
    )
    assert.equal(built, 0)

    await assert.rejects(
        applyAltoKmsWallets({ executorKmsKeyId: KEY }, {}, factory),
        /missing/
    )
    assert.equal(built, 0)

    const args: {
        executorPrivateKeys?: { signTransaction: Function; signMessage: Function; address: string }[]
        utilityPrivateKey?: { address: string }
        executorKmsKeyId?: string
        executorAddress?: string
        utilityKmsKeyId?: string
        utilityAddress?: string
    } = { ...kmsArgs }
    await applyAltoKmsWallets(args, creds, factory)
    assert.equal(built, 1)
    const account = (args.executorPrivateKeys as { signTransaction: Function; signMessage: Function }[])[0]
    const tx = {
        chainId: 8453,
        nonce: 1,
        gas: 21_000n,
        to: utility.address,
        value: 0n,
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
        type: "eip1559" as const
    }
    const unsigned = serializeTransaction(tx)
    const signed = await account.signTransaction(tx)
    assert.equal(signed.startsWith("0x02"), true)
    assert.equal(kms.signCalls, 1)
    const recovered = await recoverTransactionAddress({ serializedTransaction: signed })
    assert.equal(recovered.toLowerCase(), executor.address.toLowerCase())
    assert.equal(keccak256(unsigned).startsWith("0x"), true)

    const bad = fakeKms({ [KEY]: executor, [OTHER]: utility })
    bad.sign = async () => {
        bad.signCalls += 1
        return new Uint8Array([0x30, 0x00])
    }
    const badAccount = kmsViemAccount(bad, KEY, executor.address)
    await assert.rejects(badAccount.signTransaction!(tx), /not usable/)
    assert.equal(bad.signCalls, 1)
    await assert.rejects(badAccount.signMessage!({ message: "nope" }), /does not sign messages/)
    assert.equal(bad.signCalls, 1)

    const eip7702 = await account.signTransaction({
        chainId: 8453,
        nonce: 2,
        gas: 21_000n,
        to: utility.address,
        value: 0n,
        maxFeePerGas: 2n,
        maxPriorityFeePerGas: 1n,
        type: "eip7702",
        authorizationList: [{
            address: utility.address,
            chainId: 8453,
            nonce: 0,
            r: "0x1111111111111111111111111111111111111111111111111111111111111111",
            s: "0x2222222222222222222222222222222222222222222222222222222222222222",
            yParity: 0
        }]
    })
    assert.equal(eip7702.startsWith("0x04"), true)

    const legacy = await account.signTransaction({
        chainId: 723487,
        nonce: 3n,
        gas: 21_000n,
        to: utility.address,
        value: 0n,
        gasPrice: 1n,
        type: "legacy"
    })
    assert.equal(legacy.startsWith("0x02"), false)
    const legacyFrom = await recoverTransactionAddress({
        serializedTransaction: legacy
    })
    assert.equal(legacyFrom.toLowerCase(), executor.address.toLowerCase())
    console.log("alto kms account tests passed")
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
})
