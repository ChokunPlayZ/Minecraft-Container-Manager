import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRateLimitCache } from '../src/api/rate-limited-fetch';
import { SpigetBrowser } from '../src/components/spiget-browser';
import { renderWithAdmin as render } from '../src/test/auth';
import { catalogTarget, jsonResponse } from './catalog-fixtures';
import { testServer } from './catalog-browser-fixtures';

const resources = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: from + index,
    name: `Resource ${from + index}`,
    tag: 'A plugin',
    downloads: 1,
  }));

describe('SpigetBrowser paging', () => {
  beforeEach(() => {
    clearRateLimitCache();
    document.cookie = 'mcm_csrf=test-csrf; path=/';
    vi.spyOn(global, 'fetch').mockImplementation(async (input) =>
      jsonResponse(catalogTarget(input).includes('page=2') ? resources(21, 3) : resources(1, 20)),
    );
  });

  afterEach(() => vi.restoreAllMocks());

  it('keeps later pages and hides the button at the end of the results', async () => {
    const user = userEvent.setup();
    render(<SpigetBrowser server={testServer} installedMods={[]} onModInstalled={() => {}} />);
    await user.click(await screen.findByRole('button', { name: /Load next 20 plugins/ }));
    expect(await screen.findByText('Resource 23')).toBeInTheDocument();

    // Outlast the search debounce, which used to replace the list with page 1.
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)));
    expect(screen.getByText('Resource 1')).toBeInTheDocument();
    expect(screen.getByText('Resource 23')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load next 20 plugins/ })).not.toBeInTheDocument();
  });
});
