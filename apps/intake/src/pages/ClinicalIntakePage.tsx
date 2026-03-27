import {
  Alert,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Container,
  Divider,
  FormControlLabel,
  Slider,
  TextField,
  Typography,
} from '@mui/material';
import { QuestionnaireItem, QuestionnaireResponse, QuestionnaireResponseItem } from 'fhir/r4b';
import { FC, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useUCZambdaClient } from '../hooks/useUCZambdaClient';

const GET_TELEHEALTH_INTAKE_ZAMBDA_ID = 'get-telehealth-intake';
const SUBMIT_TELEHEALTH_INTAKE_ZAMBDA_ID = 'submit-telehealth-intake';

interface FlatQuestion {
  linkId: string;
  text: string;
  type: string;
  required: boolean;
  sectionTitle: string;
}

function flattenQuestionnaire(items: QuestionnaireItem[]): FlatQuestion[] {
  const questions: FlatQuestion[] = [];
  for (const item of items) {
    if (item.type === 'group' && item.item) {
      const sectionTitle = item.text ?? '';
      for (const child of item.item) {
        questions.push({
          linkId: child.linkId,
          text: child.text ?? child.linkId,
          type: child.type,
          required: child.required ?? false,
          sectionTitle,
        });
      }
    }
  }
  return questions;
}

function buildQRItems(
  questions: FlatQuestion[],
  answers: Record<string, string | boolean | number>
): QuestionnaireResponseItem[] {
  // Group questions back into section groups for FHIR QR format
  const sectionMap = new Map<string, QuestionnaireResponseItem>();

  for (const q of questions) {
    const answer = answers[q.linkId];
    if (answer === undefined || answer === '') continue;

    let answerValue: QuestionnaireResponseItem['answer'] = undefined;
    if (q.type === 'boolean') {
      answerValue = [{ valueBoolean: Boolean(answer) }];
    } else if (q.type === 'integer') {
      answerValue = [{ valueInteger: Number(answer) }];
    } else {
      answerValue = [{ valueString: String(answer) }];
    }

    const itemEntry: QuestionnaireResponseItem = {
      linkId: q.linkId,
      text: q.text,
      answer: answerValue,
    };

    if (!sectionMap.has(q.sectionTitle)) {
      sectionMap.set(q.sectionTitle, { linkId: q.sectionTitle, text: q.sectionTitle, item: [] });
    }
    sectionMap.get(q.sectionTitle)!.item!.push(itemEntry);
  }

  return Array.from(sectionMap.values());
}

export const ClinicalIntakePage: FC = () => {
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') ?? '';

  const zambdaClient = useUCZambdaClient({ tokenless: true });

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [questions, setQuestions] = useState<FlatQuestion[]>([]);
  const [answers, setAnswers] = useState<Record<string, string | boolean | number>>({});

  useEffect(() => {
    if (!token) {
      setError('No intake token found in the URL. Please use the link from your appointment confirmation message.');
      setLoading(false);
      return;
    }

    if (!zambdaClient) return;

    const fetchIntake = async (): Promise<void> => {
      try {
        const response = await zambdaClient.executePublic(GET_TELEHEALTH_INTAKE_ZAMBDA_ID, { token });
        const body = typeof response.output === 'string' ? JSON.parse(response.output) : response.output;

        if (body.error) {
          setError(body.error);
          setLoading(false);
          return;
        }

        const flatQuestions = flattenQuestionnaire(body.questionnaire?.item ?? []);
        setQuestions(flatQuestions);

        // Pre-fill any existing partial answers
        const existingQR: QuestionnaireResponse = body.questionnaireResponse;
        if (existingQR?.item) {
          const prefilled: Record<string, string | boolean | number> = {};
          for (const section of existingQR.item) {
            for (const item of section.item ?? []) {
              const a = item.answer?.[0];
              if (a !== undefined) {
                if (a.valueBoolean !== undefined) prefilled[item.linkId] = a.valueBoolean;
                else if (a.valueInteger !== undefined) prefilled[item.linkId] = a.valueInteger;
                else if (a.valueString !== undefined) prefilled[item.linkId] = a.valueString;
              }
            }
          }
          setAnswers(prefilled);
        }
      } catch (err: any) {
        setError(err?.message ?? 'Failed to load intake form. Please try again.');
      } finally {
        setLoading(false);
      }
    };

    void fetchIntake();
  }, [token, zambdaClient]);

  const handleSubmit = async (): Promise<void> => {
    // Validate required fields
    const missing = questions.filter((q) => q.required && !answers[q.linkId] && answers[q.linkId] !== false);
    if (missing.length > 0) {
      setError(`Please answer all required questions: ${missing.map((q) => q.text).join('; ')}`);
      return;
    }

    if (!zambdaClient) return;

    setSubmitting(true);
    setError(null);
    try {
      const items = buildQRItems(questions, answers);
      await zambdaClient.executePublic(SUBMIT_TELEHEALTH_INTAKE_ZAMBDA_ID, { token, items, completed: true });
      setSubmitted(true);
    } catch (err: any) {
      setError(err?.message ?? 'Failed to submit. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAnswerChange = (linkId: string, value: string | boolean | number): void => {
    setAnswers((prev) => ({ ...prev, [linkId]: value }));
  };

  if (loading) {
    return (
      <Box display="flex" justifyContent="center" alignItems="center" minHeight="60vh">
        <CircularProgress />
      </Box>
    );
  }

  if (submitted) {
    return (
      <Container maxWidth="sm" sx={{ py: 6, textAlign: 'center' }}>
        <Typography variant="h5" gutterBottom>
          Thank you!
        </Typography>
        <Typography variant="body1" color="text.secondary">
          Your clinical intake form has been submitted. Your provider will review your responses before your visit.
        </Typography>
      </Container>
    );
  }

  const sections = Array.from(new Set(questions.map((q) => q.sectionTitle)));

  return (
    <Container maxWidth="sm" sx={{ py: 4 }}>
      <Typography variant="h5" gutterBottom fontWeight="bold">
        Telehealth Clinical Intake
      </Typography>
      <Typography variant="body2" color="text.secondary" mb={3}>
        Please complete the following questions before your telehealth visit. Required fields are marked with *.
      </Typography>

      {error && (
        <Alert severity="error" sx={{ mb: 3 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      {sections.map((section, sIdx) => {
        const sectionQuestions = questions.filter((q) => q.sectionTitle === section);
        return (
          <Box key={section} mb={4}>
            <Typography variant="subtitle1" fontWeight="bold" mb={1}>
              {section}
            </Typography>
            <Divider sx={{ mb: 2 }} />
            {sectionQuestions.map((q) => (
              <Box key={q.linkId} mb={3}>
                <Typography variant="body2" mb={1}>
                  {q.text}
                  {q.required && (
                    <Typography component="span" color="error">
                      {' '}
                      *
                    </Typography>
                  )}
                </Typography>

                {q.type === 'boolean' && (
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={Boolean(answers[q.linkId])}
                        onChange={(e) => handleAnswerChange(q.linkId, e.target.checked)}
                      />
                    }
                    label="Yes"
                  />
                )}

                {q.type === 'integer' && (
                  <Box px={1}>
                    <Slider
                      value={Number(answers[q.linkId] ?? 0)}
                      min={0}
                      max={10}
                      step={1}
                      marks
                      valueLabelDisplay="on"
                      onChange={(_e, val) => handleAnswerChange(q.linkId, val as number)}
                    />
                    <Box display="flex" justifyContent="space-between">
                      <Typography variant="caption">0 – Not at all</Typography>
                      <Typography variant="caption">10 – Severe</Typography>
                    </Box>
                  </Box>
                )}

                {(q.type === 'string' || q.type === 'text') && (
                  <TextField
                    fullWidth
                    multiline={q.type === 'text'}
                    minRows={q.type === 'text' ? 3 : 1}
                    variant="outlined"
                    size="small"
                    value={String(answers[q.linkId] ?? '')}
                    onChange={(e) => handleAnswerChange(q.linkId, e.target.value)}
                    placeholder="Your answer..."
                  />
                )}
              </Box>
            ))}
            {sIdx < sections.length - 1 && <Divider />}
          </Box>
        );
      })}

      <Box mt={4}>
        <Button variant="contained" color="primary" fullWidth size="large" disabled={submitting} onClick={handleSubmit}>
          {submitting ? <CircularProgress size={24} color="inherit" /> : 'Submit Intake Form'}
        </Button>
      </Box>
    </Container>
  );
};

export default ClinicalIntakePage;
