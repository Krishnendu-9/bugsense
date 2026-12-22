import { describe, expect, it, vi } from 'vitest';
import { setupUser } from '../../test/user.js';
import { render, screen } from '@testing-library/react';
import ErrorInsights from './ErrorInsights.jsx';
import GitPatchModal from './GitPatchModal.jsx';
import PostMortemModal from './PostMortemModal.jsx';

// Fallback output must never be presented as model output.
describe('ErrorInsights labelling', () => {
  const insights = { possibleCause: 'Null reference', suggestedFix: 'Guard the access' };

  it('labels model output as AI analysis', () => {
    render(<ErrorInsights insights={{ ...insights, source: 'claude' }} />);
    expect(screen.getByRole('heading', { name: 'AI Analysis' })).toBeInTheDocument();
    expect(screen.queryByText(/not a model diagnosis/)).not.toBeInTheDocument();
  });

  it('labels the keyword fallback as heuristic, with an explanation', () => {
    render(<ErrorInsights insights={{ ...insights, source: 'heuristic' }} />);
    expect(screen.getByRole('heading', { name: 'Heuristic Analysis' })).toBeInTheDocument();
    expect(screen.getByText(/not a model diagnosis/)).toBeInTheDocument();
  });

  it('never labels an analysis with a missing or unknown source as Claude', () => {
    for (const source of [undefined, null, '', 'template', 'something-new']) {
      const { unmount } = render(<ErrorInsights insights={{ ...insights, source }} />);
      expect(screen.getByRole('heading', { name: 'Analysis' })).toBeInTheDocument();
      expect(screen.getByText('Source not recorded')).toBeInTheDocument();
      expect(screen.getByText(/not shown as model output/)).toBeInTheDocument();
      expect(screen.queryByText(/Claude/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('gives no source an accent tint: only the heading says where it came from', () => {
    for (const source of ['claude', 'heuristic', undefined]) {
      const { container, unmount } = render(<ErrorInsights insights={{ ...insights, source }} />);
      expect(container.innerHTML).not.toMatch(/accent/);
      unmount();
    }
  });

  it('renders backtick-marked code as code, without the backticks', () => {
    const { container } = render(
      <ErrorInsights
        insights={{
          source: 'heuristic',
          possibleCause: 'Accessing `user.id` before load',
          suggestedFix: '1. Use optional chaining (e.g., `data?.property`).\n```js\nconst total = cart?.total ?? 0;\n```',
        }}
      />
    );

    expect(screen.getByText('user.id').tagName).toBe('CODE');
    expect(screen.getByText('data?.property').tagName).toBe('CODE');
    expect(container.querySelector('pre')).toHaveTextContent('const total = cart?.total ?? 0;');
    expect(container.textContent).not.toContain('`');
  });

  it('leaves a lone backtick as plain text', () => {
    render(<ErrorInsights insights={{ source: 'claude', possibleCause: 'Stray ` in a log line', suggestedFix: 'x' }} />);
    expect(screen.getByText('Stray ` in a log line')).toBeInTheDocument();
  });

  it('says when the input came from an app rather than a person', () => {
    const { rerender } = render(<ErrorInsights insights={{ ...insights, source: 'claude' }} fromApp />);
    expect(screen.getByRole('note')).toHaveTextContent(
      'The input came from a crash report sent by an app, not from a person on the team.'
    );

    rerender(<ErrorInsights insights={{ ...insights, source: 'claude' }} />);
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('shows a skeleton while loading and nothing without insights', () => {
    const { container, rerender } = render(<ErrorInsights isLoading />);
    expect(container.querySelectorAll('.skeleton').length).toBeGreaterThan(0);

    rerender(<ErrorInsights insights={null} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('GitPatchModal', () => {
  it('shows the explanation and no diff or copy button when no patch was generated', () => {
    render(
      <GitPatchModal
        patch={{ diff: '', source: 'unavailable', explanation: 'AI patch generation needs ANTHROPIC_API_KEY.' }}
        onClose={() => {}}
      />
    );

    expect(screen.getByText('No patch available')).toBeInTheDocument();
    expect(screen.getByText(/needs ANTHROPIC_API_KEY/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Copy/ })).not.toBeInTheDocument();
  });

  it('renders a real diff with copy controls', () => {
    render(
      <GitPatchModal
        patch={{ diff: '--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-bad\n+good', source: 'claude', explanation: 'Fix' }}
        onClose={() => {}}
      />
    );

    expect(screen.getByText('+good')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copy Git Patch/ })).toBeInTheDocument();
  });

  it('labels a patch built from app crash data, and asks for review either way', () => {
    const patch = { diff: '+good', source: 'claude', explanation: 'Fix' };
    const { rerender } = render(<GitPatchModal patch={patch} onClose={() => {}} fromApp />);
    expect(screen.getByRole('note')).toHaveTextContent('Generated from crash data sent by an app. Review before applying.');

    rerender(<GitPatchModal patch={patch} onClose={() => {}} />);
    expect(screen.getByRole('note')).toHaveTextContent('Generated from the text of this bug report. Review before applying.');
  });
});

describe('GitPatchModal with a saved patch', () => {
  it('shows when the patch was generated and offers Regenerate', async () => {
    const onRegenerate = vi.fn();
    render(
      <GitPatchModal
        patch={{ diff: '+fix', explanation: 'x', source: 'claude', generatedAt: '2026-09-20T10:30:00Z' }}
        onClose={() => {}}
        onRegenerate={onRegenerate}
      />
    );

    expect(screen.getByText(/Generated by Claude on Sep 20/)).toBeInTheDocument();
    await setupUser().click(screen.getByRole('button', { name: 'Regenerate' }));
    expect(onRegenerate).toHaveBeenCalledOnce();
  });

  it('shows a skeleton while regenerating', () => {
    const { baseElement } = render(
      <GitPatchModal patch={{ diff: '+fix', source: 'claude' }} onClose={() => {}} onRegenerate={() => {}} regenerating />
    );
    expect(baseElement.querySelectorAll('.skeleton').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Regenerating/ })).toBeDisabled();
  });
});

describe('PostMortemModal', () => {
  it('flags template output as not AI-written', () => {
    render(<PostMortemModal markdown="# Incident" source="template" onClose={() => {}} />);
    expect(screen.getByText(/not written by AI/)).toBeInTheDocument();
  });

  it('shows no template notice for model output', () => {
    render(<PostMortemModal markdown="# Incident" source="claude" onClose={() => {}} />);
    expect(screen.queryByText(/not written by AI/)).not.toBeInTheDocument();
  });
});
