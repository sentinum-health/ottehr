import MicIcon from '@mui/icons-material/Mic';
import StopIcon from '@mui/icons-material/Stop';
import { Box, Chip, CircularProgress, Tooltip } from '@mui/material';
import { Room, RoomEvent } from 'livekit-client';
import { enqueueSnackbar } from 'notistack';
import { FC, useCallback, useRef, useState } from 'react';
import { IconButtonContained } from 'src/features/visits/shared/components/IconButtonContained';
import { useOystehrAPIClient } from 'src/features/visits/shared/hooks/useOystehrAPIClient';
import { useAppointmentData } from 'src/features/visits/shared/stores/appointment/appointment.store';

type ScribeState = 'idle' | 'connecting' | 'recording' | 'stopping' | 'done' | 'error';

const STATE_LABELS: Record<ScribeState, string> = {
  idle: 'AI Scribe',
  connecting: 'Connecting…',
  recording: 'Recording',
  stopping: 'Processing…',
  done: 'Scribe Done',
  error: 'Scribe Error',
};

const STATE_COLORS: Record<ScribeState, 'default' | 'primary' | 'success' | 'error' | 'warning'> = {
  idle: 'default',
  connecting: 'primary',
  recording: 'error',
  stopping: 'warning',
  done: 'success',
  error: 'error',
};

export const ScribeSession: FC = () => {
  const { encounter, appointment, patient, practitioners } = useAppointmentData();
  const apiClient = useOystehrAPIClient();
  const [state, setState] = useState<ScribeState>('idle');
  const roomRef = useRef<Room | null>(null);

  const patientId = patient?.id;

  const providerId = practitioners?.find(
    (p) =>
      encounter?.participant?.some(
        (ep) => typeof ep.individual?.reference === 'string' && ep.individual.reference.includes(`Practitioner/${p.id}`)
      )
  )?.id;

  const startScribe = useCallback(async () => {
    if (!apiClient || !encounter?.id || !appointment?.id || !patientId || !providerId) {
      enqueueSnackbar('Missing required data to start scribe session', { variant: 'error' });
      return;
    }

    try {
      setState('connecting');

      const { token, livekitUrl } = await apiClient.startScribeSession({
        encounterId: encounter.id,
        appointmentId: appointment.id,
        patientId,
        providerId,
      });

      const room = new Room();
      roomRef.current = room;

      room.on(RoomEvent.Disconnected, () => {
        setState((prev) => (prev === 'recording' ? 'stopping' : prev));
      });

      await room.connect(livekitUrl, token);
      await room.localParticipant.setMicrophoneEnabled(true);

      setState('recording');
    } catch (error) {
      console.error('Error starting scribe session', error);
      enqueueSnackbar('Failed to start scribe session', { variant: 'error' });
      setState('error');
    }
  }, [apiClient, encounter?.id, appointment?.id, patientId, providerId]);

  const stopScribe = useCallback(async () => {
    setState('stopping');
    try {
      await roomRef.current?.disconnect();
      roomRef.current = null;
      setState('done');
    } catch (error) {
      console.error('Error stopping scribe session', error);
      setState('error');
    }
  }, []);

  const resetScribe = useCallback(() => {
    setState('idle');
  }, []);

  const isRecording = state === 'recording';
  const isLoading = state === 'connecting' || state === 'stopping';
  const isActive = isRecording || isLoading;

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
      {state !== 'idle' && (
        <Chip
          label={STATE_LABELS[state]}
          color={STATE_COLORS[state]}
          size="small"
          onDelete={state === 'done' || state === 'error' ? resetScribe : undefined}
          icon={isLoading ? <CircularProgress size={12} color="inherit" /> : undefined}
        />
      )}

      {!isActive && state !== 'done' && state !== 'error' && (
        <Tooltip title="Start AI Scribe — records and transcribes this encounter">
          <span>
            <IconButtonContained onClick={startScribe} variant="primary.lighter">
              <MicIcon />
            </IconButtonContained>
          </span>
        </Tooltip>
      )}

      {isRecording && (
        <Tooltip title="Stop AI Scribe">
          <span>
            <IconButtonContained onClick={stopScribe} variant="error">
              <StopIcon />
            </IconButtonContained>
          </span>
        </Tooltip>
      )}
    </Box>
  );
};
