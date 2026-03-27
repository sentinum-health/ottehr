import { Box, Chip, Typography } from '@mui/material';
import { QuestionnaireResponseItem } from 'fhir/r4b';
import { FC } from 'react';
import { useAppointmentData } from '../../../stores/appointment/appointment.store';
import { VisitNoteItem } from '../../VisitNoteItem';

function formatAnswer(item: QuestionnaireResponseItem): string | undefined {
  const answer = item.answer?.[0];
  if (!answer) return undefined;
  if (answer.valueBoolean !== undefined) return answer.valueBoolean ? 'Yes' : 'No';
  if (answer.valueInteger !== undefined) return String(answer.valueInteger);
  if (answer.valueString !== undefined) return answer.valueString;
  return undefined;
}

export const ClinicalIntakeCard: FC = () => {
  const { clinicalIntakeQR } = useAppointmentData();

  if (!clinicalIntakeQR) {
    return null;
  }

  const isCompleted = clinicalIntakeQR.status === 'completed';
  const sections = clinicalIntakeQR.item ?? [];

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, width: '100%' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography variant="h5" color="primary.dark">
          Telehealth Clinical Intake
        </Typography>
        <Chip
          label={isCompleted ? 'Completed' : 'In progress'}
          color={isCompleted ? 'success' : 'warning'}
          size="small"
          variant="outlined"
        />
      </Box>

      {!isCompleted && (
        <Typography variant="body2" color="text.secondary">
          Patient has not yet completed the clinical intake form.
        </Typography>
      )}

      {sections.map((section) => {
        const sectionItems = section.item ?? [];
        const answeredItems = sectionItems.filter((item) => formatAnswer(item) !== undefined);
        if (answeredItems.length === 0) return null;

        return (
          <Box key={section.linkId} sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
            <Typography variant="subtitle2" color="text.secondary" sx={{ mt: 1, fontWeight: 600 }}>
              {section.text}
            </Typography>
            {answeredItems.map((item) => (
              <VisitNoteItem key={item.linkId} label={item.text ?? item.linkId} value={formatAnswer(item)} noMaxWidth />
            ))}
          </Box>
        );
      })}
    </Box>
  );
};
