import { APIGatewayProxyResult } from 'aws-lambda';
import { createHmac, timingSafeEqual } from 'crypto';
import { Condition, DocumentReference, MedicationRequest, Observation } from 'fhir/r4b';
import { getSecret, SecretsKeys } from 'utils';
import { createOystehrClient, getAuth0Token, topLevelCatch, wrapHandler, ZambdaInput } from '../../shared';

// M2M token cached across warm lambda invocations
let cachedToken: string;

interface ScribeCondition {
  icd10_code: string;
  display: string;
  notes?: string;
}

interface ScribeMedication {
  name: string;
  dose?: string;
  frequency?: string;
  route?: string;
}

interface ScribeObservation {
  loinc_code?: string;
  display: string;
  value: string;
}

interface ScribeWebhookPayload {
  encounter_id: string;
  patient_id: string;
  conditions?: ScribeCondition[];
  medications?: ScribeMedication[];
  observations?: ScribeObservation[];
  soap_note?: string;
  hmac_signature: string;
}

function verifyHmac(payload: Omit<ScribeWebhookPayload, 'hmac_signature'>, signature: string, secret: string): boolean {
  const body = JSON.stringify(payload);
  const expected = createHmac('sha256', secret).update(body).digest('hex');
  try {
    return timingSafeEqual(
      Buffer.from(expected, 'hex') as unknown as NodeJS.ArrayBufferView,
      Buffer.from(signature, 'hex') as unknown as NodeJS.ArrayBufferView
    );
  } catch {
    return false;
  }
}

export const index = wrapHandler('scribe-webhook', async (input: ZambdaInput): Promise<APIGatewayProxyResult> => {
  try {
    const { hmac_signature, ...payloadBody } = input.body as unknown as ScribeWebhookPayload;
    const { encounter_id, patient_id, conditions, medications, observations, soap_note } = payloadBody;

    console.log(
      `[scribe-webhook] received: encounter=${encounter_id} patient=${patient_id} ` +
        `conditions=${conditions?.length ?? 0} medications=${medications?.length ?? 0} ` +
        `observations=${observations?.length ?? 0} soap_note=${soap_note ? 'yes' : 'no'}`
    );

    if (!encounter_id || !patient_id) {
      console.warn('[scribe-webhook] Missing required fields: encounter_id or patient_id');
      return {
        statusCode: 400,
        body: JSON.stringify({ message: 'encounter_id and patient_id are required' }),
      };
    }

    const scribeSigningSecret = getSecret(SecretsKeys.SCRIBE_SIGNING_SECRET, input.secrets);
    console.log(
      `[scribe-webhook] SCRIBE_SIGNING_SECRET set=${Boolean(
        scribeSigningSecret && !scribeSigningSecret.startsWith('#{var')
      )}`
    );

    const hmacValid = verifyHmac(payloadBody, hmac_signature, scribeSigningSecret);
    if (!hmacValid) {
      console.warn(
        '[scribe-webhook] HMAC validation failed — check SCRIBE_SIGNING_SECRET matches Python agent signing_key'
      );
      return {
        statusCode: 401,
        body: JSON.stringify({ message: 'Invalid HMAC signature' }),
      };
    }
    console.log('[scribe-webhook] HMAC validated OK');

    if (!cachedToken) {
      cachedToken = await getAuth0Token(input.secrets);
    } else {
      console.log('[scribe-webhook] reusing cached M2M token');
    }

    const oystehr = createOystehrClient(cachedToken, input.secrets);

    const encounterRef = `Encounter/${encounter_id}`;
    const patientRef = `Patient/${patient_id}`;

    const createPromises: Promise<unknown>[] = [];

    if (conditions && conditions.length > 0) {
      console.log(`[scribe-webhook] creating ${conditions.length} Condition(s)`);
      for (const cond of conditions) {
        const resource: Condition = {
          resourceType: 'Condition',
          clinicalStatus: {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
          },
          code: {
            coding: [
              {
                system: 'http://hl7.org/fhir/sid/icd-10',
                code: cond.icd10_code,
                display: cond.display,
              },
            ],
            text: cond.display,
          },
          subject: { reference: patientRef },
          encounter: { reference: encounterRef },
          note: cond.notes ? [{ text: cond.notes }] : undefined,
        };
        createPromises.push(oystehr.fhir.create(resource));
      }
    }

    if (medications && medications.length > 0) {
      console.log(`[scribe-webhook] creating ${medications.length} MedicationRequest(s)`);
      for (const med of medications) {
        const resource: MedicationRequest = {
          resourceType: 'MedicationRequest',
          status: 'draft',
          intent: 'proposal',
          medicationCodeableConcept: { text: med.name },
          subject: { reference: patientRef },
          encounter: { reference: encounterRef },
          dosageInstruction: [
            {
              text: [med.dose, med.frequency, med.route].filter(Boolean).join(', ') || undefined,
              route: med.route ? { text: med.route } : undefined,
            },
          ],
        };
        createPromises.push(oystehr.fhir.create(resource));
      }
    }

    if (observations && observations.length > 0) {
      console.log(`[scribe-webhook] creating ${observations.length} Observation(s)`);
      for (const obs of observations) {
        const resource: Observation = {
          resourceType: 'Observation',
          status: 'final',
          code: {
            coding: obs.loinc_code ? [{ system: 'http://loinc.org', code: obs.loinc_code, display: obs.display }] : [],
            text: obs.display,
          },
          subject: { reference: patientRef },
          encounter: { reference: encounterRef },
          valueString: obs.value,
        };
        createPromises.push(oystehr.fhir.create(resource));
      }
    }

    if (soap_note) {
      console.log('[scribe-webhook] creating DocumentReference (SOAP note)');
      const noteBase64 = Buffer.from(soap_note, 'utf-8').toString('base64');
      const resource: DocumentReference = {
        resourceType: 'DocumentReference',
        status: 'current',
        type: {
          coding: [
            {
              system: 'http://loinc.org',
              code: '11506-3',
              display: 'Progress note',
            },
          ],
        },
        subject: { reference: patientRef },
        context: { encounter: [{ reference: encounterRef }] },
        content: [
          {
            attachment: {
              contentType: 'text/plain',
              data: noteBase64,
              title: 'AI Scribe SOAP Note',
            },
          },
        ],
      };
      createPromises.push(oystehr.fhir.create(resource));
    }

    const results = await Promise.allSettled(createPromises);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length > 0) {
      failed.forEach((r, i) => {
        const reason = r.status === 'rejected' ? r.reason : '';
        console.error(`[scribe-webhook] resource creation ${i} failed:`, reason);
      });
      throw new Error(`${failed.length}/${createPromises.length} FHIR resources failed to create`);
    }

    console.log(`[scribe-webhook] complete: encounter=${encounter_id} resources created=${createPromises.length}`);

    return {
      statusCode: 200,
      body: JSON.stringify({ success: true, resourcesCreated: createPromises.length }),
    };
  } catch (error: any) {
    const ENVIRONMENT = getSecret(SecretsKeys.ENVIRONMENT, input.secrets);
    await topLevelCatch('scribe-webhook', error, ENVIRONMENT);
    return {
      statusCode: 500,
      body: JSON.stringify({ message: `Error processing scribe webhook: ${error.message}` }),
    };
  }
});
