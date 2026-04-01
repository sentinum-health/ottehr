import { APIGatewayProxyResult } from 'aws-lambda';
import { createHmac, timingSafeEqual } from 'crypto';
import { Condition, MedicationStatement, Observation } from 'fhir/r4b';
import { getSecret, SecretsKeys } from 'utils';
import { createOystehrClient, getAuth0Token, topLevelCatch, wrapHandler, ZambdaInput } from '../../shared';

// M2M token cached across warm lambda invocations
let cachedToken: string;

const PRIVATE_EXTENSION_BASE_URL = 'https://fhir.zapehr.com/r4/StructureDefinitions';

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
    const { hmac_signature, ...payloadBody } = JSON.parse(input.body as string) as ScribeWebhookPayload;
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

    // Runtime guard: LLMs can return unexpected types; ensure note text is always a plain string.
    const toNoteText = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

    // Conditions → Condition with 'diagnosis' meta tag (shows in Assessment tab)
    if (conditions && conditions.length > 0) {
      console.log(`[scribe-webhook] creating ${conditions.length} Condition(s) with diagnosis meta tag`);
      for (const cond of conditions) {
        const noteText = toNoteText(cond.notes);
        const resource: Condition = {
          resourceType: 'Condition',
          meta: {
            tag: [{ code: 'diagnosis', system: `${PRIVATE_EXTENSION_BASE_URL}/diagnosis` }],
          },
          clinicalStatus: {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }],
          },
          code: {
            coding: [{ system: 'http://hl7.org/fhir/sid/icd-10', code: cond.icd10_code, display: cond.display }],
            text: cond.display,
          },
          subject: { reference: patientRef },
          encounter: { reference: encounterRef },
          note: noteText ? [{ text: noteText }] : undefined,
        };
        createPromises.push(oystehr.fhir.create(resource));
      }
    }

    // Medications → MedicationStatement with 'current-medication' meta tag (shows in Medical History tab)
    if (medications && medications.length > 0) {
      console.log(
        `[scribe-webhook] creating ${medications.length} MedicationStatement(s) with current-medication meta tag`
      );
      for (const med of medications) {
        const dosageText = [med.dose, med.frequency, med.route].filter(Boolean).join(', ');
        const resource: MedicationStatement = {
          resourceType: 'MedicationStatement',
          meta: {
            tag: [{ code: 'current-medication', system: `${PRIVATE_EXTENSION_BASE_URL}/current-medication` }],
          },
          status: 'active',
          medicationCodeableConcept: { text: med.name },
          subject: { reference: patientRef },
          context: { reference: encounterRef },
          dosage: dosageText ? [{ text: dosageText }] : undefined,
        };
        createPromises.push(oystehr.fhir.create(resource));
      }
    }

    // Observations → raw LOINC-coded Observations (stored as clinical data, not wired to vitals tab)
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

    // SOAP note → Condition with 'history-of-present-illness' meta tag (shows in HPI tab)
    const soapNoteText = toNoteText(soap_note);
    if (soapNoteText) {
      console.log('[scribe-webhook] creating Condition (history-of-present-illness) from SOAP note');
      const resource: Condition = {
        resourceType: 'Condition',
        meta: {
          tag: [
            { code: 'history-of-present-illness', system: `${PRIVATE_EXTENSION_BASE_URL}/history-of-present-illness` },
          ],
        },
        subject: { reference: patientRef },
        encounter: { reference: encounterRef },
        note: [{ text: soapNoteText }],
      };
      createPromises.push(oystehr.fhir.create(resource));
    }

    const results = await Promise.allSettled(createPromises);
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length > 0) {
      failed.forEach((r, i) => {
        const reason = r.status === 'rejected' ? r.reason : '';
        console.error(
          `[scribe-webhook] resource creation ${i} failed:`,
          reason instanceof Error ? reason.message : reason,
          (reason as any)?.cause ? JSON.stringify((reason as any).cause) : ''
        );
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
