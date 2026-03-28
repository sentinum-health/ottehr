import { APIGatewayProxyResult } from 'aws-lambda';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { getSecret, SecretsKeys, StartScribeSessionInput } from 'utils';
import { topLevelCatch, wrapHandler, ZambdaInput } from '../../shared';

export const index = wrapHandler('start-scribe-session', async (input: ZambdaInput): Promise<APIGatewayProxyResult> => {
  try {
    const { encounterId, appointmentId, patientId, providerId } = input.body as unknown as StartScribeSessionInput;

    if (!encounterId || !appointmentId || !patientId || !providerId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ message: 'encounterId, appointmentId, patientId, and providerId are required' }),
      };
    }

    const livekitApiKey = getSecret(SecretsKeys.LIVEKIT_API_KEY, input.secrets);
    const livekitApiSecret = getSecret(SecretsKeys.LIVEKIT_API_SECRET, input.secrets);
    const livekitUrl = getSecret(SecretsKeys.LIVEKIT_URL, input.secrets);
    const scribeSigningSecret = getSecret(SecretsKeys.SCRIBE_SIGNING_SECRET, input.secrets);
    const scribeWebhookZambdaId = getSecret(SecretsKeys.SCRIBE_WEBHOOK_ZAMBDA_ID, input.secrets);
    const oystehrBaseUrl = getSecret(SecretsKeys.OYSTEHR_BASE_URL, input.secrets);

    const webhookUrl = `${oystehrBaseUrl}/zambda/${scribeWebhookZambdaId}/execute-public`;
    const roomName = `scribe-${encounterId}-${Date.now()}`;

    const roomMetadata = JSON.stringify({
      encounter_id: encounterId,
      patient_id: patientId,
      provider_id: providerId,
      oystehr_webhook_url: webhookUrl,
      signing_key: scribeSigningSecret,
    });

    const roomService = new RoomServiceClient(livekitUrl, livekitApiKey, livekitApiSecret);
    await roomService.createRoom({
      name: roomName,
      metadata: roomMetadata,
      emptyTimeout: 300,
      maxParticipants: 10,
    });

    const token = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: `provider-${providerId}`,
      ttl: '4h',
    });
    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: false,
      canPublishData: false,
    });
    const jwt = await token.toJwt();

    console.log(`Scribe session created: room=${roomName}, encounter=${encounterId}`);

    return {
      statusCode: 200,
      body: JSON.stringify({
        roomName,
        token: jwt,
        livekitUrl,
      }),
    };
  } catch (error: any) {
    const ENVIRONMENT = getSecret(SecretsKeys.ENVIRONMENT, input.secrets);
    await topLevelCatch('start-scribe-session', error, ENVIRONMENT);
    return {
      statusCode: 500,
      body: JSON.stringify({ message: `Error starting scribe session: ${error.message}` }),
    };
  }
});
