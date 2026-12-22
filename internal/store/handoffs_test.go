package store

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func TestHandoffsLifecycleAndLeaseConflicts(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	created, err := st.CreateHandoff(ctx, CreateHandoffInput{
		Repo:         "snxwboard",
		Branch:       "feat/handoffs",
		Title:        "Wire local handoffs",
		FromAgent:    "claude",
		FromSession:  "sess-1",
		ToAgent:      "codex",
		GitHead:      "abc1234",
		Summary:      "Store schema done",
		Remaining:    "Wire MCP tools",
		Rejected:     "Nested markdown",
		Verification: "go test ./...",
		Files:        []string{"internal/store/handoffs.go"},
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Status != "open" || created.Version != 1 {
		t.Fatalf("unexpected initial state: %+v", created)
	}

	listed, err := st.ListHandoffs(ctx, "open", "SNXW", 10)
	if err != nil || len(listed) != 1 || listed[0].ID != created.ID {
		t.Fatalf("list open: len=%d err=%v", len(listed), err)
	}

	now := int64(1_700_000_000_000)
	claimed, err := st.PickupHandoff(ctx, PickupHandoffInput{
		ID:         created.ID,
		Agent:      "codex",
		Version:    1,
		TTLSeconds: 60,
		NowMS:      now,
	})
	if err != nil {
		t.Fatalf("pickup: %v", err)
	}
	if claimed.Status != "claimed" || claimed.LeaseAgent != "codex" || claimed.Version != 2 {
		t.Fatalf("unexpected claimed state: %+v", claimed)
	}

	if _, err := st.PickupHandoff(ctx, PickupHandoffInput{
		ID:      created.ID,
		Agent:   "cursor",
		Version: 1,
		NowMS:   now + 1000,
	}); !errors.Is(err, ErrHandoffConflict) {
		t.Fatalf("stale version err = %v, want ErrHandoffConflict", err)
	}

	if _, err := st.PickupHandoff(ctx, PickupHandoffInput{
		ID:    created.ID,
		Agent: "cursor",
		NowMS: now + 1000,
	}); !errors.Is(err, ErrHandoffConflict) {
		t.Fatalf("foreign active lease err = %v, want ErrHandoffConflict", err)
	}

	takeover, err := st.PickupHandoff(ctx, PickupHandoffInput{
		ID:    created.ID,
		Agent: "cursor",
		NowMS: now + 61_000,
	})
	if err != nil {
		t.Fatalf("takeover after expiry: %v", err)
	}
	if takeover.LeaseAgent != "cursor" || takeover.Version != 3 {
		t.Fatalf("unexpected takeover: %+v", takeover)
	}

	if _, err := st.CompleteHandoff(ctx, CompleteHandoffInput{
		ID:    created.ID,
		Agent: "codex",
		NowMS: now + 62_000,
	}); !errors.Is(err, ErrHandoffConflict) {
		t.Fatalf("foreign complete err = %v, want ErrHandoffConflict", err)
	}

	done, err := st.CompleteHandoff(ctx, CompleteHandoffInput{
		ID:           created.ID,
		Agent:        "cursor",
		Summary:      "All wired",
		Verification: "go test -race ./...",
		NowMS:        now + 62_000,
	})
	if err != nil {
		t.Fatalf("complete: %v", err)
	}
	if done.Status != "done" || done.LeaseAgent != "" || done.LeaseExpiresAt != 0 || done.Version != 4 {
		t.Fatalf("unexpected done state: %+v", done)
	}

	if _, err := st.PickupHandoff(ctx, PickupHandoffInput{
		ID:    created.ID,
		Agent: "claude",
		NowMS: now + 63_000,
	}); !errors.Is(err, ErrHandoffConflict) {
		t.Fatalf("pickup done err = %v, want ErrHandoffConflict", err)
	}
}

func TestHandoffsMissingReturnsNotFound(t *testing.T) {
	ctx := context.Background()
	st := openTestStore(t)

	if _, err := st.GetHandoff(ctx, "hoff_missing"); !errors.Is(err, ErrHandoffNotFound) {
		t.Fatalf("get missing err = %v", err)
	}
	if _, err := st.PickupHandoff(ctx, PickupHandoffInput{ID: "hoff_missing", Agent: "a"}); !errors.Is(err, ErrHandoffNotFound) {
		t.Fatalf("pickup missing err = %v", err)
	}
	if _, err := st.CompleteHandoff(ctx, CompleteHandoffInput{ID: "hoff_missing", Agent: "a"}); !errors.Is(err, ErrHandoffNotFound) {
		t.Fatalf("complete missing err = %v", err)
	}
}
