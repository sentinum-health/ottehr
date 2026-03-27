import { APIGatewayProxyResult } from 'aws-lambda';
import { Questionnaire, QuestionnaireResponse } from 'fhir/r4b';
import { jwtVerify } from 'jose';
import { getSecret, SecretsKeys } from 'utils';
import { createOystehrClient, getAuth0Token, topLevelCatch, wrapHandler, ZambdaInput } from '../../../shared';

const ZAMBDA_NAME = 'get-telehealth-intake';
const TELEHEALTH_INTAKE_QUESTIONNAIRE_URL = 'https://ottehr.com/FHIR/Questionnaire/telehealth-clinical-intake';

let oystehrToken: string;

export const index = wrapHandler(ZAMBDA_NAME, async (input: ZambdaInput): Promise<APIGatewayProxyResult> => {
  try {
    if (!input.body) {
      throw new Error('No request body provided');
    }

    const { token } = JSON.parse(input.body) as { token: string };

    if (!token) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'token is required' }),
      };
    }

    const signingSecret = getSecret(SecretsKeys.CLINICAL_INTAKE_SIGNING_SECRET, input.secrets);
    const secretKey = new TextEncoder().encode(signingSecret);

    let appointmentId: string;
    let qrId: string;
    try {
      const { payload } = await jwtVerify(token, secretKey);
      appointmentId = payload['appointmentId'] as string;
      qrId = payload['qrId'] as string;
    } catch {
      return {
        statusCode: 401,
        body: JSON.stringify({ error: 'Invalid or expired intake token' }),
      };
    }

    if (!appointmentId || !qrId) {
      return {
        statusCode: 400,
        body: JSON.stringify({ error: 'Token payload is missing required fields' }),
      };
    }

    if (!oystehrToken) {
      console.log('getting token');
      oystehrToken = await getAuth0Token(input.secrets);
    } else {
      console.log('already have token');
    }

    const oystehr = createOystehrClient(oystehrToken, input.secrets);

    // Fetch the questionnaire by canonical URL
    const questionnaires = (
      await oystehr.fhir.search<Questionnaire>({
        resourceType: 'Questionnaire',
        params: [{ name: 'url', value: TELEHEALTH_INTAKE_QUESTIONNAIRE_URL }],
      })
    ).unbundle();

    const questionnaire = questionnaires.find((q) => q.resourceType === 'Questionnaire') as Questionnaire | undefined;

    if (!questionnaire) {
      throw new Error(`Questionnaire not found for URL: ${TELEHEALTH_INTAKE_QUESTIONNAIRE_URL}`);
    }

    // Fetch the QuestionnaireResponse
    const qr = await oystehr.fhir.get<QuestionnaireResponse>({ resourceType: 'QuestionnaireResponse', id: qrId });

    return {
      statusCode: 200,
      body: JSON.stringify({ questionnaire, questionnaireResponse: qr }),
    };
  } catch (error: any) {
    const ENVIRONMENT = getSecret(SecretsKeys.ENVIRONMENT, input.secrets);
    return topLevelCatch(ZAMBDA_NAME, error, ENVIRONMENT);
  }
});
