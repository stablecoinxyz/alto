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
    const replaced: { executorPrivateKeys?: { address: string }[]; utilityPrivateKey?: { address: string } } = {
        executorPrivateKeys: [{ address: "0x0000000000000000000000000000000000000001" }],
        utilityPrivateKey: { address: "0x0000000000000000000000000000000000000002" }
    }
    await applyAltoKmsWallets(replaced, fullEnv, kms)
    assert.equal(replaced.executorPrivateKeys?.[0].address.toLowerCase(), executor.address.toLowerCase())
    assert.equal(replaced.utilityPrivateKey?.address.toLowerCase(), utility.address.toLowerCase())
    assert.equal(kms.signCalls, 0)

    await assert.rejects(
        applyAltoKmsWallets({}, { ALTO_EXECUTOR_KMS_KEY_ID: KEY }, kms),
        /missing/
    )

    const args: { executorPrivateKeys?: unknown; utilityPrivateKey?: unknown } = {}
    await applyAltoKmsWallets(args, fullEnv, kms)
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
    console.log("alto kms account tests passed")
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
})
