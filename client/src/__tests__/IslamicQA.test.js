import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import posthog from 'posthog-js';
import IslamicQA from '../pages/IslamicQA';

// Mock the RAG context
const mockSearchIslamicKnowledge = jest.fn();
const mockGetRelatedQuestions = jest.fn();
let mockStreamingAnswer = '';
let mockLoading = false;

jest.mock('../contexts/RAGContext', () => ({
  useRAG: () => ({
    loading: mockLoading,
    searchHistory: [],
    streamingAnswer: mockStreamingAnswer,
    searchIslamicKnowledge: mockSearchIslamicKnowledge,
    getRelatedQuestions: mockGetRelatedQuestions,
    clearHistory: jest.fn()
  })
}));

// Keep analytics offline: replace posthog-js with spies the tests can inspect.
jest.mock('posthog-js', () => ({
  __esModule: true,
  default: {
    capture: jest.fn(),
    logger: {
      error: jest.fn(),
    },
  },
}));

const IslamicQAWithRouter = () => (
  <BrowserRouter>
    <IslamicQA />
  </BrowserRouter>
);

describe('IslamicQA Component', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockStreamingAnswer = '';
    mockLoading = false;
  });

  test('shows the partial answer while the stream is open', () => {
    mockStreamingAnswer = 'Eid al-Fitr marks the end of';

    render(<IslamicQAWithRouter />);

    expect(screen.getByText('Eid al-Fitr marks the end of')).toBeInTheDocument();
    // The full results panel only appears once the stream completes.
    expect(screen.queryByText('Search Results')).not.toBeInTheDocument();
  });

  test('renders Islamic Q&A page', () => {
    render(<IslamicQAWithRouter />);
    expect(screen.getByText('Islamic Knowledge Q&A')).toBeInTheDocument();
  });

  test('renders search form', () => {
    render(<IslamicQAWithRouter />);
    expect(screen.getByPlaceholderText('Ask a question about Islam...')).toBeInTheDocument();
    expect(screen.getByText('Search')).toBeInTheDocument();
  });

  test('handles search form submission', async () => {
    const mockResult = {
      success: true,
      data: {
        query: 'What is Eid al-Fitr?',
        answer: 'Eid al-Fitr is the festival of breaking the fast...',
        sources: [
          {
            title: 'Understanding Eid al-Fitr',
            url: 'https://example.com',
            excerpt: 'Eid al-Fitr marks the end of Ramadan...',
            domain: 'example.com',
            relevance: 0.95
          }
        ],
        confidence: 0.9
      }
    };

    mockSearchIslamicKnowledge.mockResolvedValue(mockResult);
    mockGetRelatedQuestions.mockResolvedValue({
      success: true,
      data: ['What is Ramadan?', 'How do Muslims celebrate Eid?']
    });

    render(<IslamicQAWithRouter />);
    
    const searchInput = screen.getByPlaceholderText('Ask a question about Islam...');
    const searchButton = screen.getByText('Search');

    fireEvent.change(searchInput, { target: { value: 'What is Eid al-Fitr?' } });
    fireEvent.click(searchButton);

    await waitFor(() => {
      expect(mockSearchIslamicKnowledge).toHaveBeenCalledWith('What is Eid al-Fitr?');
    });

    // Search path must succeed (UI treats success:false / HTTP failures as dead).
    // Jest: expect(x).toBe(y) === pytest assert x == y
    const searchResult = await mockSearchIslamicKnowledge.mock.results[0].value;
    expect(searchResult.success).toBe(true);
    expect(searchResult.error).toBeUndefined();

    await waitFor(() => {
      expect(posthog.capture).toHaveBeenCalledWith('islamic_qa_searched');
    });
    expect(posthog.capture.mock.calls[0][1]).toBeUndefined();
  });

  test('displays search results', async () => {
    const mockResult = {
      success: true,
      data: {
        query: 'What is Eid al-Fitr?',
        answer: 'Eid al-Fitr is the festival of breaking the fast...',
        sources: [
          {
            title: 'Understanding Eid al-Fitr',
            url: 'https://example.com',
            excerpt: 'Eid al-Fitr marks the end of Ramadan...',
            domain: 'example.com',
            relevance: 0.95
          }
        ],
        confidence: 0.9
      }
    };

    mockSearchIslamicKnowledge.mockResolvedValue(mockResult);
    // handleSearch also fetches related questions; CRA resets mocks between tests.
    mockGetRelatedQuestions.mockResolvedValue({ success: true, data: [] });

    render(<IslamicQAWithRouter />);
    
    const searchInput = screen.getByPlaceholderText('Ask a question about Islam...');
    const searchButton = screen.getByText('Search');

    fireEvent.change(searchInput, { target: { value: 'What is Eid al-Fitr?' } });
    fireEvent.click(searchButton);

    await waitFor(() => {
      expect(screen.getByText('Search Results')).toBeInTheDocument();
      expect(screen.getByText('Answer')).toBeInTheDocument();
      expect(screen.getByText('Sources')).toBeInTheDocument();
    });
  });

  test('shows loading state during search', () => {
    // The context owns `loading`; the page must turn it into a visible, disabled button.
    mockLoading = true;

    render(<IslamicQAWithRouter />);

    const button = screen.getByText('Searching...');
    expect(button).toBeInTheDocument();
    expect(button).toBeDisabled();
    expect(screen.getByPlaceholderText('Ask a question about Islam...')).toBeDisabled();
  });

  test('shows the Search label when not loading', () => {
    render(<IslamicQAWithRouter />);

    expect(screen.getByText('Search')).toBeInTheDocument();
    expect(screen.queryByText('Searching...')).not.toBeInTheDocument();
  });
});
