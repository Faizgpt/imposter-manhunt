BEGIN;

ALTER TABLE public.rooms
  DROP CONSTRAINT rooms_game_status_valid,
  ADD CONSTRAINT rooms_game_status_valid
    CHECK (
      game_status IN (
        'waiting',
        'starting',
        'in_progress',
        'finished',
        'aborted'
      )
    );

ALTER TABLE public.rooms
  ADD COLUMN interruption_reason text,
  ADD COLUMN interrupted_at timestamptz,
  ADD CONSTRAINT rooms_aborted_interruption_consistent
    CHECK (
      (
        game_status = 'aborted'
        AND interruption_reason IS NOT NULL
        AND interrupted_at IS NOT NULL
      )
      OR
      (
        game_status <> 'aborted'
        AND interruption_reason IS NULL
        AND interrupted_at IS NULL
      )
    );

COMMIT;
