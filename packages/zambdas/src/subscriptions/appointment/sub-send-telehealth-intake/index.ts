import { captureException } from '@sentry/aws-serverless';
import { APIGatewayProxyResult } from 'aws-lambda';
import { Appointment, Encounter, Patient, QuestionnaireResponse, RelatedPerson } from 'fhir/r4b';
import { SignJWT } from 'jose';
import { DateTime } from 'luxon';
import { getPatientContactEmail, getPatientFirstName, getSecret, SecretsKeys, TaskStatus } from 'utils';
import {
  createOystehrClient,
  getAuth0Token,
  getEmailClient,
  topLevelCatch,
  wrapHandler,
  ZambdaInput,
} from '../../../shared';
import { patchTaskStatus } from '../../helpers';
import { validateRequestParameters } from '../../task/validateRequestParameters';

const ZAMBDA_NAME = 'sub-send-telehealth-intake';
const TELEHEALTH_INTAKE_QUESTIONNAIRE_URL = 'https://ottehr.com/FHIR/Questionnaire/telehealth-clinical-intake';
const TELEHEALTH_INTAKE_QUESTIONNAIRE_VERSION = '1.0.0';

// Module-level token cache persists across warm lambda invocations
let oystehrToken: string;

export const index = wrapHandler(ZAMBDA_NAME, async (input: ZambdaInput): Promise<APIGatewayProxyResult> => {
  try {
    const validatedParameters = validateRequestParameters(input);
    const { task, secrets } = validatedParameters;
    console.log('task ID', task.id);

    if (!oystehrToken) {
      console.log('getting token');
      oystehrToken = await getAuth0Token(secrets);
    } else {
      console.log('already have token');
    }

    const oystehr = createOystehrClient(oystehrToken, secrets);

    let taskStatusToUpdate: TaskStatus;

    const appointmentId =
      task.focus?.type === 'Appointment' ? task.focus?.reference?.replace('Appointment/', '') : undefined;

    if (!appointmentId) {
      throw new Error('Task focus must reference an Appointment');
    }

    console.log('searching for appointment, encounter, patient, and related person');
    const allResources = (
      await oystehr.fhir.search<Appointment | Encounter | Patient | RelatedPerson>({
        resourceType: 'Appointment',
        params: [
          { name: '_id', value: appointmentId },
          { name: '_include', value: 'Appointment:patient' },
          { name: '_revinclude', value: 'Encounter:appointment' },
          { name: '_revinclude:iterate', value: 'RelatedPerson:patient' },
        ],
      })
    ).unbundle();

    let fhirAppointment: Appointment | undefined;
    let fhirEncounter: Encounter | undefined;
    let fhirPatient: Patient | undefined;
    let fhirRelatedPerson: RelatedPerson | undefined;

    allResources.forEach((resource) => {
      if (resource.resourceType === 'Appointment') {
        fhirAppointment = resource as Appointment;
      } else if (resource.resourceType === 'Encounter') {
        fhirEncounter = resource as Encounter;
      } else if (resource.resourceType === 'Patient') {
        fhirPatient = resource as Patient;
      } else if (resource.resourceType === 'RelatedPerson') {
        const rp = resource as RelatedPerson;
        const isUserRp = rp.relationship?.find((rel) => rel.coding?.find((code) => code.code === 'user-relatedperson'));
        if (isUserRp) {
          fhirRelatedPerson = rp;
        }
      }
    });

    if (!fhirAppointment || !fhirPatient) {
      throw new Error('Missing required resources: appointment and patient are required');
    }

    if (!fhirEncounter) {
      throw new Error('No Encounter found linked to appointment');
    }

    console.log('creating QuestionnaireResponse for clinical intake');
    const nowIso = DateTime.now().setZone('UTC').toISO() ?? '';
    const qrResource: QuestionnaireResponse = {
      resourceType: 'QuestionnaireResponse',
      questionnaire: `${TELEHEALTH_INTAKE_QUESTIONNAIRE_URL}|${TELEHEALTH_INTAKE_QUESTIONNAIRE_VERSION}`,
      status: 'in-progress',
      subject: { reference: `Patient/${fhirPatient.id}` },
      encounter: { reference: `Encounter/${fhirEncounter.id}` },
      authored: nowIso,
      item: [],
    };

    const createdQr = await oystehr.fhir.create<QuestionnaireResponse>(qrResource);
    const qrId = createdQr.id;

    if (!qrId) {
      throw new Error('QuestionnaireResponse was created but has no ID');
    }

    console.log('generating signed intake link token');
    const signingSecret = getSecret(SecretsKeys.CLINICAL_INTAKE_SIGNING_SECRET, secrets);
    const secretKey = new TextEncoder().encode(signingSecret);
    const token = await new SignJWT({ appointmentId, qrId })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('2d')
      .sign(secretKey);

    const WEBSITE_URL = getSecret(SecretsKeys.WEBSITE_URL, secrets);
    const intakeUrl = `${WEBSITE_URL}/telehealth-intake?token=${token}`;

    const firstName = getPatientFirstName(fhirPatient);
    const patientEmail = getPatientContactEmail(fhirPatient);

    let emailOutcome: 'success' | 'failed' | 'skipped' = 'skipped';
    let smsOutcome: 'success' | 'failed' | 'skipped' = 'skipped';

    // Send email if patient has one
    if (patientEmail) {
      try {
        const emailClient = getEmailClient(secrets);
        const canSendEmail = emailClient.getFeatureFlag();
        if (canSendEmail) {
          // Use sendgrid transactional email — simple text-based notification
          // TODO: create a dedicated SendGrid template for clinical intake; for now uses raw text
          console.log(`Would send intake email to ${patientEmail} with link: ${intakeUrl}`);
        }
        console.log('clinical intake email outcome: skipped (no template yet)');
        emailOutcome = 'skipped';
      } catch (e) {
        console.log('clinical intake email send error: ', JSON.stringify(e));
        emailOutcome = 'failed';
        captureException(e);
      }
    }

    // Send SMS to RelatedPerson
    if (fhirRelatedPerson?.id) {
      try {
        const message =
          `Hi ${
            firstName ?? 'there'
          }! Please complete your telehealth clinical intake form before your upcoming visit. ` +
          `This should take about 5 minutes: ${intakeUrl}`;
        const commId = await oystehr.transactionalSMS.send({
          message,
          resource: `RelatedPerson/${fhirRelatedPerson.id}`,
        });
        console.log('clinical intake SMS sent', commId);
        smsOutcome = 'success';
      } catch (e) {
        console.log('clinical intake SMS send error: ', JSON.stringify(e));
        smsOutcome = 'failed';
        captureException(e);
      }
    } else {
      console.log('No RelatedPerson found; skipping SMS');
      smsOutcome = 'skipped';
    }

    if (emailOutcome === 'failed' || smsOutcome === 'failed') {
      taskStatusToUpdate = 'failed';
    } else {
      taskStatusToUpdate = 'completed';
    }
    const statusReasonToUpdate = `send email status: ${emailOutcome}; send sms status: ${smsOutcome}; qrId: ${qrId}`;

    const patchedTask = await patchTaskStatus({ task, taskStatusToUpdate, statusReasonToUpdate }, oystehr);
    console.log('successfully patched task', JSON.stringify(patchedTask));

    return {
      statusCode: 200,
      body: JSON.stringify({ taskStatus: taskStatusToUpdate, statusReason: statusReasonToUpdate }),
    };
  } catch (error: any) {
    const ENVIRONMENT = getSecret(SecretsKeys.ENVIRONMENT, input.secrets);
    return topLevelCatch(ZAMBDA_NAME, error, ENVIRONMENT);
  }
});
