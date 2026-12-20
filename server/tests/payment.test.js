jest.mock('stripe', () => {
  return jest.fn(() => ({
    paymentIntents: {
      create: jest.fn(),
      search: jest.fn(),
      retrieve: jest.fn()
    },
    webhooks: {
      constructEvent: jest.fn()
    }
  }));
});

jest.mock('../models', () => {
  const rows = new Map();

  return {
    User: {},
    Payment: {
      __rows: rows,
      findOne: jest.fn(async ({ where }) => rows.get(where.stripePaymentIntentId) || null),
      create: jest.fn(async (data) => {
        const row = { id: `pay_${rows.size + 1}`, ...data };
        rows.set(data.stripePaymentIntentId, row);
        return row;
      })
    }
  };
});

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req, res, next) => next(),
  optionalAuth: (req, res, next) => next()
}));

const express = require('express');
const request = require('supertest');
const Stripe = require('stripe');
const { Payment } = require('../models');
const paymentRoutes = require('../routes/payment');

const stripeClient = Stripe.mock.results[0].value;

const app = express();
app.use(express.json());
app.use('/api/payment', paymentRoutes);

const checkoutId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

const paymentBody = {
  amount: 40,
  donorName: 'Amina Yusuf',
  familySize: 4,
  paymentType: 'zakat_al_fitr',
  checkoutId
};

describe('POST /api/payment/create-intent', () => {
  beforeEach(() => {
    Payment.__rows.clear();
    Payment.findOne.mockClear();
    Payment.create.mockClear();
    stripeClient.paymentIntents.create.mockReset();
    stripeClient.paymentIntents.search.mockReset();
  });

  it('reuses the same Stripe PaymentIntent when two requests share a checkoutId', async () => {
    const paymentIntent = {
      id: 'pi_same',
      client_secret: 'pi_same_secret',
      amount: 4000,
      status: 'requires_payment_method',
      metadata: { checkoutId }
    };

    stripeClient.paymentIntents.search
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [paymentIntent] });
    stripeClient.paymentIntents.create.mockResolvedValue(paymentIntent);

    const first = await request(app)
      .post('/api/payment/create-intent')
      .send(paymentBody)
      .expect(200);

    const second = await request(app)
      .post('/api/payment/create-intent')
      .send(paymentBody)
      .expect(200);

    expect(first.body.paymentId).toBe(second.body.paymentId);
    expect(first.body.clientSecret).toBe(second.body.clientSecret);
    expect(stripeClient.paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(stripeClient.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 4000,
        metadata: expect.objectContaining({ checkoutId })
      }),
      { idempotencyKey: checkoutId }
    );
    expect(Payment.create).toHaveBeenCalledTimes(1);
  });

  it('does not create a second PaymentIntent when the first Stripe create fails and the client retries', async () => {
    const paymentIntent = {
      id: 'pi_retry',
      client_secret: 'pi_retry_secret',
      amount: 4000,
      status: 'requires_payment_method',
      metadata: { checkoutId }
    };

    stripeClient.paymentIntents.search.mockResolvedValue({ data: [] });
    stripeClient.paymentIntents.create
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce(paymentIntent);

    await request(app)
      .post('/api/payment/create-intent')
      .send(paymentBody)
      .expect(500);

    const retry = await request(app)
      .post('/api/payment/create-intent')
      .send(paymentBody)
      .expect(200);

    expect(retry.body.clientSecret).toBe('pi_retry_secret');
    expect(stripeClient.paymentIntents.create).toHaveBeenCalledTimes(2);
    expect(stripeClient.paymentIntents.create.mock.calls[0][1]).toEqual({
      idempotencyKey: checkoutId
    });
    expect(stripeClient.paymentIntents.create.mock.calls[1][1]).toEqual({
      idempotencyKey: checkoutId
    });
    expect(Payment.create).toHaveBeenCalledTimes(1);
  });

  it('returns a friendly message when Stripe already shows this checkoutId as succeeded', async () => {
    stripeClient.paymentIntents.search.mockResolvedValue({
      data: [{
        id: 'pi_paid',
        client_secret: 'pi_paid_secret',
        amount: 4000,
        status: 'succeeded',
        metadata: { checkoutId }
      }]
    });

    const response = await request(app)
      .post('/api/payment/create-intent')
      .send(paymentBody)
      .expect(409);

    expect(response.body.message).toBe('This payment is already complete.');
    expect(stripeClient.paymentIntents.create).not.toHaveBeenCalled();
    expect(Payment.create).not.toHaveBeenCalled();
  });

  it('still returns the clientSecret when the Postgres write fails', async () => {
    stripeClient.paymentIntents.search.mockResolvedValue({ data: [] });
    stripeClient.paymentIntents.create.mockResolvedValue({
      id: 'pi_db_down',
      client_secret: 'pi_db_down_secret',
      amount: 4000,
      status: 'requires_payment_method',
      metadata: { checkoutId }
    });
    Payment.findOne.mockRejectedValueOnce(new Error('database unavailable'));

    const response = await request(app)
      .post('/api/payment/create-intent')
      .send(paymentBody)
      .expect(200);

    expect(response.body.clientSecret).toBe('pi_db_down_secret');
  });
});
