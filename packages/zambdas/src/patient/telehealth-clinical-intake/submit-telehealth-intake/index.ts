import { APIGatewayProxyResult } from 'aws-lambda';
import { QuestionnaireResponseItem } from 'fhir/r4b';
import { jwtVerify } from 'jose';
import { DateTime } from 'luxon';
import { getSecret, SecretsKeys } from 'utils';
import { createOystehrClient, getAuth0Token, topLevelCatch, wrapHandler, ZambdaInput } from '../../../shared';

const ZAMBDA_NAME = 'submit-telehealth-intake';

let oystehrToken: string;

export const index = wrapHandler(ZAMBDA_NAME, async (input: ZambdaInput): Promise<APIGatewayProxyResult> => {
  try {
    if (!input.body) {
      throw new Error('No request body provided');
    }

    const { token, items, completed } = JSON.parse(input.body) as {
      token: string;
      items: QuestionnaireResponseItem[];
      completed: boolean;
    };

    if (!token) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'token is required' }),
      };
    }

    const signingSecret = getSecret(SecretsKeys.CLINICAL_INTAKE_SIGNING_SECRET, input.secrets);
    const secretKey = new TextEncoder().encode(signingSecret);

    let qrId: string;
    try {
      const { payload } = await jwtVerify(token, secretKey);
      qrId = payload['qrId'] as string;
    } catch {
      return {
        statusCode: 401,
        body: JSON.stringify({ error: 'Invalid or expired intake token' }),
      };
    }

    if (!qrId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Token payload is missing qrId' }),
      };
    }

    if (!oystehrToken) {
      console.log('getting token');
      oystehrToken = await getAuth0Token(input.secrets);
    } else {
      console.log('already have token');
    }

    const oystehr = createOystehrClient(oystehrToken, input.secrets);

    const nowIso = DateTime.now().setZone('UTC').toISO() ?? '';
    const status = completed ? 'completed' : 'in-progress';

    await oystehr.fhir.patch({
      resourceType: 'QuestionnaireResponse',
      id: qrId,
      operations: [
        { op: 'add', path: '/item', value: items ?? [] },
        { op: 'replace', path: '/status', value: status },
        { op: 'add', path: '/authored', value: nowIso },
      ],
    });

    console.log(`QuestionnaireResponse ${qrId} updated to status: ${status}`);

    return {
      statusCode: 200,
      body: JSON.stringify({ success: true, status }),
    };
  } catch (error: any) {
    const ENVIRONMENT = getSecret(SecretsKeys.ENVIRONMENT, input.secrets);
    return topLevelCatch(ZAMBDA_NAME, error, ENVIRONMENT);
  }
});
