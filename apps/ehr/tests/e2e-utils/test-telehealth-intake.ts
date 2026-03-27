/**
 * End-to-end test for the telehealth clinical intake flow.
 *
 * Tests:
 *   1. Creating a Task that triggers sub-send-telehealth-intake subscription
 *   2. Polling for the resulting QuestionnaireResponse
 *   3. Calling get-telehealth-intake (http_open)
 *   4. Calling submit-telehealth-intake (http_open)
 *   5. Verifying the QR is completed in FHIR
 *
 * Usage:
 *   npx tsx apps/ehr/tests/e2e-utils/test-telehealth-intake.ts [appointmentId]
 *
 * If no appointmentId is provided, it will query for the most recent telemed appointment.
 */

import Oystehr from '@oystehr/sdk';
import { Appointment, Encounter, Patient, QuestionnaireResponse, Task } from 'fhir/r4b';
import { readFileSync } from 'fs';

const local = JSON.parse(readFileSync('./packages/zambdas/.env/local.json', 'utf-8'));

const AUTH0_ENDPOINT = 'https://auth.zapehr.com/oauth/token';
const AUTH0_AUDIENCE = 'https://api.zapehr.com';
const FHIR_API = 'https://fhir-api.zapehr.com/r4';
const PROJECT_API = 'https://project-api.zapehr.com/v1';
const TELEHEALTH_INTAKE_QR_URL = 'https://ottehr.com/FHIR/Questionnaire/telehealth-clinical-intake';
const TASK_CODE_SYSTEM = 'https://fhir.ottehr.com/CodeSystem/ottehr-system-task';
const TASK_CODE = 'send-telehealth-intake';

async function getToken(): Promise<string> {
  const res = await fetch(AUTH0_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: local.AUTH0_CLIENT,
      client_secret: local.AUTH0_SECRET,
      audience: AUTH0_AUDIENCE,
      grant_type: 'client_credentials',
    }),
  });
  const data = (await res.json()) as any;
  if (!data.access_token) throw new Error(`Auth0 failed: ${JSON.stringify(data)}`);
  return data.access_token;
}

function createClient(token: string): Oystehr {
  return new Oystehr({ accessToken: token, fhirApiUrl: FHIR_API, projectApiUrl: PROJECT_API });
}

async function findRecentTelemedAppointment(
  oystehr: Oystehr
): Promise<{ appointment: Appointment; encounter: Encounter; patient: Patient } | null> {
  console.log('🔍 Searching for recent telemed appointments...');
  const resources = (
    await oystehr.fhir.search<Appointment | Encounter | Patient>({
      resourceType: 'Appointment',
      params: [
        { name: 'service-type', value: 'telemedicine' },
        { name: '_sort', value: '-date' },
        { name: '_count', value: '5' },
        { name: '_include', value: 'Appointment:patient' },
        { name: '_revinclude', value: 'Encounter:appointment' },
      ],
    })
  ).unbundle();

  const appointment = resources.find((r) => r.resourceType === 'Appointment') as Appointment | undefined;
  const encounter = resources.find((r) => r.resourceType === 'Encounter') as Encounter | undefined;
  const patient = resources.find((r) => r.resourceType === 'Patient') as Patient | undefined;

  if (!appointment || !encounter || !patient) {
    console.log('  Resources found:', resources.map((r) => `${r.resourceType}/${r.id}`).join(', ') || 'none');
    return null;
  }

  return { appointment, encounter, patient };
}

async function createIntakeTask(oystehr: Oystehr, appointmentId: string): Promise<Task> {
  console.log(`📋 Creating intake Task for appointment ${appointmentId}...`);
  const task = await oystehr.fhir.create<Task>({
    resourceType: 'Task',
    status: 'requested',
    intent: 'order',
    code: {
      coding: [{ system: TASK_CODE_SYSTEM, code: TASK_CODE }],
    },
    description: 'Send telehealth clinical intake (test)',
    focus: { type: 'Appointment', reference: `Appointment/${appointmentId}` },
    authoredOn: new Date().toISOString(),
  });
  console.log(`  ✅ Task created: ${task.id}`);
  return task;
}

async function pollForQR(
  oystehr: Oystehr,
  appointmentId: string,
  maxAttempts = 20
): Promise<QuestionnaireResponse | null> {
  console.log('⏳ Polling for QuestionnaireResponse (subscription may take 5-30s to fire)...');
  for (let i = 0; i < maxAttempts; i++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));

    const resources = (
      await oystehr.fhir.search<QuestionnaireResponse>({
        resourceType: 'QuestionnaireResponse',
        params: [
          { name: 'questionnaire', value: `${TELEHEALTH_INTAKE_QR_URL}|1.0.0` },
          { name: '_sort', value: '-_lastUpdated' },
          { name: '_count', value: '5' },
        ],
      })
    ).unbundle() as QuestionnaireResponse[];

    if (resources.length > 0) {
      const qr = resources[0];
      console.log(`  ✅ QuestionnaireResponse found: ${qr.id} (status: ${qr.status})`);
      return qr;
    }

    process.stdout.write(`  Attempt ${i + 1}/${maxAttempts}... `);
  }
  console.log('\n  ❌ Timed out waiting for QuestionnaireResponse');
  return null;
}

async function executePublicWithProjectId(zambdaId: string, body: Record<string, unknown>): Promise<any> {
  const projectId = local.PROJECT_ID;
  const res = await fetch(`https://project-api.zapehr.com/v1/zambda/${zambdaId}/execute-public`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-oystehr-project-id': projectId,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`HTTP ${res.status}: ${err}`);
  }
  return res.json();
}

async function testGetTelehealthIntake(token: string): Promise<any> {
  console.log('📥 Testing get-telehealth-intake (http_open)...');
  try {
    const result = await executePublicWithProjectId('get-telehealth-intake', { token });
    console.log('  ✅ get-telehealth-intake succeeded');
    console.log('  Questionnaire URL:', result?.questionnaire?.url);
    console.log('  QR status:', result?.questionnaireResponse?.status);
    return result;
  } catch (e: any) {
    console.log('  ❌ get-telehealth-intake failed:', e.message);
    return null;
  }
}

async function testSubmitTelehealthIntake(token: string): Promise<void> {
  console.log('📤 Testing submit-telehealth-intake (http_open)...');
  const testItems = [
    {
      linkId: 'consents-page',
      item: [
        { linkId: 'private-location', answer: [{ valueBoolean: true }] },
        { linkId: 'confirm-name-dob', answer: [{ valueString: 'Test Patient, 01/01/1990' }] },
        { linkId: 'current-physical-address', answer: [{ valueString: '123 Test St, New York, NY 10001' }] },
        { linkId: 'telehealth-consent', answer: [{ valueBoolean: true }] },
        { linkId: 'audio-video-clear', answer: [{ valueBoolean: true }] },
      ],
    },
    {
      linkId: 'chief-complaint-page',
      item: [
        { linkId: 'primary-reason-visit', answer: [{ valueString: 'Test complaint - headache' }] },
        { linkId: 'symptom-severity', answer: [{ valueInteger: 5 }] },
      ],
    },
  ];

  try {
    await executePublicWithProjectId('submit-telehealth-intake', { token, items: testItems, completed: true });
    console.log('  ✅ submit-telehealth-intake succeeded');
  } catch (e: any) {
    console.log('  ❌ submit-telehealth-intake failed:', e.message);
  }
}

async function verifyQRCompleted(oystehr: Oystehr, qrId: string): Promise<void> {
  console.log('✔️  Verifying QR is completed in FHIR...');
  const qr = await oystehr.fhir.get<QuestionnaireResponse>({ resourceType: 'QuestionnaireResponse', id: qrId });
  if (qr.status === 'completed') {
    console.log('  ✅ QR status: completed');
    console.log('  Item count:', qr.item?.length ?? 0, 'top-level groups');
  } else {
    console.log(`  ⚠️  QR status: ${qr.status} (expected: completed)`);
  }
}

async function main(): Promise<void> {
  console.log('\n🏥 Telehealth Clinical Intake — End-to-End Test\n');

  const token = await getToken();
  const oystehr = createClient(token);

  // Determine appointment to use
  let appointmentId = process.argv[2];
  let encounterId: string | undefined;

  if (appointmentId) {
    console.log(`Using provided appointment ID: ${appointmentId}`);
    // Get encounter for the appointment
    const resources = (
      await oystehr.fhir.search<Encounter>({
        resourceType: 'Encounter',
        params: [{ name: 'appointment', value: appointmentId }],
      })
    ).unbundle() as Encounter[];
    encounterId = resources[0]?.id;
  } else {
    const found = await findRecentTelemedAppointment(oystehr);
    if (!found) {
      console.error('❌ No telemed appointment found. Please create one first:');
      console.error('   1. Open the EHR app (http://localhost:4002)');
      console.error('   2. Create a new telemed appointment');
      console.error('   3. Re-run this script with the appointment ID');
      process.exit(1);
    }
    appointmentId = found.appointment.id!;
    encounterId = found.encounter.id;
    console.log(`\nUsing appointment: ${appointmentId}`);
    console.log(`Encounter: ${encounterId}`);
  }

  // Step 1: Create Task to trigger subscription
  const task = await createIntakeTask(oystehr, appointmentId);

  // Step 2: Poll for QuestionnaireResponse
  const qr = await pollForQR(oystehr, appointmentId);
  if (!qr || !qr.id) {
    console.error('\n❌ Test failed: subscription did not fire or did not create QR');
    console.error('   Check Oystehr console → Subscriptions → sub-send-telehealth-intake');
    console.error('   Make sure the subscription criteria matches:');
    console.error(`   Task?code=${TASK_CODE_SYSTEM}|${TASK_CODE}&status=requested`);
    process.exit(1);
  }

  // Extract token from QR — we need to re-generate one for testing
  // (The real token was sent via SMS; here we derive one for testing using local signing secret)
  console.log('\n🔑 Generating test JWT token...');
  const { SignJWT } = await import('jose');
  const signingSecret = local.CLINICAL_INTAKE_SIGNING_SECRET;
  if (!signingSecret) {
    console.error('  ❌ CLINICAL_INTAKE_SIGNING_SECRET not found in local.json');
    process.exit(1);
  }
  const secretKey = new TextEncoder().encode(signingSecret);
  const jwtToken = await new SignJWT({ appointmentId, qrId: qr.id })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('2d')
    .sign(secretKey);
  console.log('  ✅ JWT token generated');
  console.log(`\n🌐 Patient intake URL:\n   http://localhost:3002/telehealth-intake?token=${jwtToken}\n`);

  // Step 3: Test get-telehealth-intake
  const getResult = await testGetTelehealthIntake(jwtToken);

  // Step 4: Test submit-telehealth-intake
  if (getResult) {
    await testSubmitTelehealthIntake(jwtToken);

    // Step 5: Verify
    await verifyQRCompleted(oystehr, qr.id);
  }

  console.log('\n✅ All tests complete!');
  console.log('\nNext steps:');
  console.log('1. Open the patient intake URL above in a browser to test the UI form');
  console.log('2. Open the EHR appointment → Review tab to see the Clinical Intake Card');
  console.log(`   http://localhost:4002/telemed/appointments/${appointmentId}`);

  // Cleanup
  console.log(`\n🧹 Task ID for cleanup: ${task.id}`);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
