import { randomUUID } from 'node:crypto';
import { RPC_ENDPOINT } from '../wire/frame.ts';
import { decodeRpcContent } from '../wire/rpc-envelope.ts';
import {
  MessageType,
  PbApplicationLostResponseSchema,
  PbApplicationLostSchema,
  PbAuthenticationInitiationRequestSchema,
  PbAuthenticationInitiationResponseSchema,
  PbRegisterApplicationRequestSchema,
  PbRegisterApplicationResponseSchema,
  PbRequestSlotsSchema,
  PbSaslRequestSchema,
  PbUnregisterShuffleResponseSchema,
  PbUnregisterShuffleSchema,
  type DecodedRequestSlotsResponse,
  type PbApplicationLostResponse,
  type PbUnregisterShuffleResponse,
  decodeProto,
  decodeRequestSlotsResponse,
  encodeProto,
} from '../wire/transport.ts';
import { MismatchError, type TlsConnectionOptions, type TransportSession, openSession } from './session.ts';
import { type EndpointRpcOptions, sendDirectTransportRpc, sendEndpointRpc } from './worker-client.ts';

export interface RequestSlotsInput {
  applicationId: string;
  shuffleId: number;
  partitionIdList?: number[];
  hostname?: string;
  shouldReplicate?: boolean;
  requestId?: string;
  storageType?: number;
  shouldRackAware?: boolean;
  maxWorkers?: number;
  availableStorageTypes?: number;
  packed?: boolean;
  tagsExpr?: string;
}

const MASTER_CLIENT_UUID = randomUUID();
let masterCallId = 0;

function nextMasterRequestId(): string {
  masterCallId += 1;
  return `${MASTER_CLIENT_UUID}#${masterCallId}`;
}

export async function requestSlots(
  port: number,
  params: RequestSlotsInput,
  options: EndpointRpcOptions = {},
): Promise<DecodedRequestSlotsResponse> {
  const payload = encodeProto(PbRequestSlotsSchema, {
    applicationId: params.applicationId,
    shuffleId: params.shuffleId,
    partitionIdList: params.partitionIdList ?? [0],
    hostname: params.hostname ?? '127.0.0.1',
    shouldReplicate: Boolean(params.shouldReplicate),
    requestId: params.requestId ?? nextMasterRequestId(),
    storageType: params.storageType ?? 1,
    userIdentifier: { tenantId: 'default', name: 'oracle' },
    shouldRackAware: Boolean(params.shouldRackAware),
    maxWorkers: params.maxWorkers ?? 0,
    availableStorageTypes: params.availableStorageTypes ?? 2,
    packed: Boolean(params.packed),
    tagsExpr: params.tagsExpr ?? '',
  });
  const reply = await sendEndpointRpc(port, MessageType.REQUEST_SLOTS, payload, {
    ...options,
    endpoint: RPC_ENDPOINT.MASTER,
  });
  if (reply.messageType !== MessageType.REQUEST_SLOTS_RESPONSE) {
    throw new MismatchError(`Expected REQUEST_SLOTS_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeRequestSlotsResponse(reply.payload);
}

export async function unregisterShuffle(
  port: number,
  { appId, shuffleId, requestId = nextMasterRequestId() }: { appId: string; shuffleId: number; requestId?: string },
  options: EndpointRpcOptions = {},
): Promise<PbUnregisterShuffleResponse> {
  const reply = await sendEndpointRpc(
    port,
    MessageType.UNREGISTER_SHUFFLE,
    encodeProto(PbUnregisterShuffleSchema, { appId, shuffleId, requestId }),
    { ...options, endpoint: RPC_ENDPOINT.MASTER },
  );
  if (reply.messageType !== MessageType.UNREGISTER_SHUFFLE_RESPONSE) {
    throw new MismatchError(`Expected UNREGISTER_SHUFFLE_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbUnregisterShuffleResponseSchema, reply.payload);
}

export async function applicationLost(
  port: number,
  { appId, requestId = nextMasterRequestId() }: { appId: string; requestId?: string },
  options: EndpointRpcOptions = {},
): Promise<PbApplicationLostResponse> {
  const reply = await sendEndpointRpc(
    port,
    MessageType.APPLICATION_LOST,
    encodeProto(PbApplicationLostSchema, { appId, requestId }),
    { ...options, endpoint: RPC_ENDPOINT.MASTER },
  );
  if (reply.messageType !== MessageType.APPLICATION_LOST_RESPONSE) {
    throw new MismatchError(`Expected APPLICATION_LOST_RESPONSE, got ${reply.messageTypeName}`);
  }
  return decodeProto(PbApplicationLostResponseSchema, reply.payload);
}

export async function registerApplication(
  port: number,
  { appId, secret }: { appId: string; secret: string },
  timeoutMs = 15000,
  tls?: TlsConnectionOptions,
): Promise<TransportSession> {
  const session = await openSession(port, { tls, timeoutMs });
  try {
    const initRes = await sendDirectTransportRpc(
      session,
      MessageType.AUTHENTICATION_INITIATION_REQUEST,
      encodeProto(PbAuthenticationInitiationRequestSchema, {
        version: '1.0',
        authEnabled: true,
        saslMechanisms: [
          { mechanism: 'ANONYMOUS', authTypes: [1] },
          { mechanism: 'DIGEST-MD5', authTypes: [2] },
        ],
      }),
      timeoutMs,
    );
    if (!initRes.ok) throw new MismatchError(`AuthenticationInitiation failed: ${initRes.error}`);
    const initMsg = decodeRpcContent(initRes.body);
    if (initMsg.kind !== 'transport' || initMsg.messageType !== MessageType.AUTHENTICATION_INITIATION_RESPONSE) {
      throw new MismatchError(`Expected AUTHENTICATION_INITIATION_RESPONSE, got ${initMsg.kind}`);
    }
    if (!decodeProto(PbAuthenticationInitiationResponseSchema, initMsg.payload).authEnabled) {
      throw new MismatchError('Master reported authEnabled=false during application registration');
    }

    const anonRes = await sendDirectTransportRpc(
      session,
      MessageType.SASL_REQUEST,
      encodeProto(PbSaslRequestSchema, { method: 'ANONYMOUS', authType: 1, payload: Buffer.from('celeborn', 'utf8') }),
      timeoutMs,
    );
    if (!anonRes.ok) throw new MismatchError(`ANONYMOUS client SASL failed: ${anonRes.error}`);

    const regRes = await sendDirectTransportRpc(
      session,
      MessageType.REGISTER_APPLICATION_REQUEST,
      encodeProto(PbRegisterApplicationRequestSchema, { id: appId, secret }),
      timeoutMs,
    );
    if (!regRes.ok) throw new MismatchError(`RegisterApplication failed: ${regRes.error}`);
    const regMsg = decodeRpcContent(regRes.body);
    if (regMsg.kind !== 'transport' || regMsg.messageType !== MessageType.REGISTER_APPLICATION_RESPONSE) {
      throw new MismatchError(`Expected REGISTER_APPLICATION_RESPONSE, got ${regMsg.kind}`);
    }
    if (!decodeProto(PbRegisterApplicationResponseSchema, regMsg.payload).status) {
      throw new MismatchError(`RegisterApplication returned status=false for ${appId}`);
    }
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}
