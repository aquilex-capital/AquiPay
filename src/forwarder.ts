import {
  concatHex,
  encodeAbiParameters,
  getContractAddress,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { FACTORY_BYTECODE } from './bytecode.ts'

export const factoryAbi = parseAbi([
  'function implementation() view returns (address)',
  'function destination() view returns (address)',
  'function forwarderAddress(bytes32 salt) view returns (address)',
  'function sweep(address token, bytes32[] salts)',
  'event ForwarderDeployed(address indexed forwarder, bytes32 indexed salt)',
  'event FlushFailed(address indexed forwarder, bytes32 indexed salt)',
])

export const forwarderAbi = parseAbi(['function factory() view returns (address)'])

export const erc20Abi = parseAbi([
  'function balanceOf(address account) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])

/**
 * The deterministic deployment proxy, at this address on every chain. Forge
 * sends `new X{salt: ...}` through it too, so contracts/script/Deploy.s.sol
 * and the sweeper make the same factory.
 */
export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C'

/** As in contracts/script/Deploy.s.sol. */
const FACTORY_SALT = keccak256(toHex('aquipay.forwarder-factory.v1'))

function factoryInitCode(destination: Address): Hex {
  return concatHex([FACTORY_BYTECODE, encodeAbiParameters([{ type: 'address' }], [destination])])
}

/**
 * Where the factory that sweeps to `destination` is, or will be: the same
 * address on every chain, known before anything is deployed.
 */
export function factoryAddress(destination: Address): Address {
  return getContractAddress({
    opcode: 'CREATE2',
    from: CREATE2_DEPLOYER,
    salt: FACTORY_SALT,
    bytecode: factoryInitCode(destination),
  })
}

/** What to send the CREATE2 deployer to make that factory: the salt, then the code. */
export function factoryDeployData(destination: Address): Hex {
  return concatHex([FACTORY_SALT, factoryInitCode(destination)])
}

/** The factory creates the forwarder implementation in its constructor, i.e. with nonce 1. */
export function implementationAddress(factory: Address): Address {
  return getContractAddress({ from: factory, nonce: 1n })
}

export function invoiceSalt(invoiceId: string): Hex {
  return keccak256(toHex(`aquipay:invoice:${invoiceId}`))
}

/** Whether an invoice's address is the configured factory's forwarder for its salt, and so the one it can sweep. */
export function isForwarderOf(
  config: { factory: Address; implementation: Address },
  invoice: { salt: Hex; address: string },
): boolean {
  return forwarderAddress(config.factory, config.implementation, invoice.salt).toLowerCase() === invoice.address.toLowerCase()
}

/**
 * Mirrors OpenZeppelin `Clones.predictDeterministicAddress`: the CREATE2
 * address of an EIP-1167 minimal proxy deployed by the factory.
 */
export function forwarderAddress(factory: Address, implementation: Address, salt: Hex): Address {
  const bytecode = concatHex([
    '0x3d602d80600a3d3981f3363d3d373d3d3d363d73',
    implementation,
    '0x5af43d82803e903d91602b57fd5bf3',
  ])
  return getContractAddress({ opcode: 'CREATE2', from: factory, salt, bytecode })
}
