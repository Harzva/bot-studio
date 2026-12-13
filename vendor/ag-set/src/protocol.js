import { readFileSync } from 'node:fs'
import Ajv2020 from 'ajv/dist/2020.js'

export const PROTOCOL_VERSION = '0.1'
export const OPERATIONS = Object.freeze(['catalog', 'read', 'propose', 'apply', 'status'])

const schema = JSON.parse(readFileSync(new URL('../spec/ag-set-0.1.schema.json', import.meta.url), 'utf8'))
const wireValidator = new Ajv2020({ ownProperties: true })
wireValidator.addSchema(schema)
const valueValidator = new Ajv2020({ ownProperties: true, addUsedSchema: false, validateFormats: false })

export function getOperationSchema(operation, direction) {
  if (!OPERATIONS.includes(operation) || !['request', 'response'].includes(direction)) {
    throw new TypeError('Unknown AG Set operation or schema direction')
  }

  const name = operation + (direction === 'request' ? 'Request' : 'Response')
  const root = schema.$defs[name]
  const definitions = {}
  function includeReferences(value) {
    if (value === null || typeof value !== 'object') return
    if (typeof value.$ref === 'string') {
      const key = value.$ref.slice('#/$defs/'.length)
      if (!Object.hasOwn(definitions, key)) {
        definitions[key] = schema.$defs[key]
        includeReferences(definitions[key])
      }
    }
    for (const child of Object.values(value)) includeReferences(child)
  }
  includeReferences(root)
  return structuredClone({ $schema: schema.$schema, type: 'object', ...root, $defs: definitions })
}

export function matchesSchema(name, value) {
  const validate = wireValidator.getSchema(schema.$id + '#/$defs/' + name)
  if (!validate) throw new TypeError('Unknown AG Set schema definition')
  return validate(value)
}

export function compileValueSchema(valueSchema) {
  return valueValidator.compile(valueSchema)
}

export function copyJson(value) {
  return JSON.parse(JSON.stringify(value))
}
