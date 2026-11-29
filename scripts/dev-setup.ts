// Deploys MockUSDT to the local anvil node, puts Multicall3 at its usual
// address (anvil has none), and prints the matching .env lines. The factory
// is left to the sweeper, which deploys it on its first sweep, as it does on
// a real chain. Run `npm run contracts:build` first.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWalletClient, getAddress, http, parseUnits, publicActions, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { foundry } from 'viem/chains'
import { factoryAddress } from '../src/forwarder.ts'

const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8545'
// Well-known anvil development accounts #0 (deployer) and #1 (payer).
const deployer = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const PAYER: Address = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const DESTINATION = getAddress(process.env.DESTINATION ?? '0x00000000000000000000000000000000000d3571')

const client = createWalletClient({ account: deployer, chain: foundry, transport: http(RPC_URL) }).extend(publicActions)

function artifact(name: string) {
  const path = join(import.meta.dirname, '..', 'contracts', 'out', `${name}.sol`, `${name}.json`)
  const json = JSON.parse(readFileSync(path, 'utf8'))
  return { abi: json.abi, bytecode: json.bytecode.object, deployedBytecode: json.deployedBytecode.object }
}

await client.request({
  method: 'anvil_setCode' as never,
  params: ['0xcA11bde05977b3631167028862bE2a173976CA11', artifact('Multicall3').deployedBytecode] as never,
})
const { abi, bytecode } = artifact('MockUSDT')
const usdt = (await client.waitForTransactionReceipt({ hash: await client.deployContract({ abi, bytecode, args: [6] }) }))
  .contractAddress!
const mint = await client.writeContract({ address: usdt, abi, functionName: 'mint', args: [PAYER, parseUnits('10000', 6)] })
await client.waitForTransactionReceipt({ hash: mint })

console.log(`DESTINATION_ADDRESS=${DESTINATION}`)
console.log(`USDT_ADDRESS_LOCAL=${usdt}`)
console.error(`Minted 10000 mock USDT to ${PAYER}; sweeps go to ${DESTINATION}, through the factory at ${factoryAddress(DESTINATION)}`)
