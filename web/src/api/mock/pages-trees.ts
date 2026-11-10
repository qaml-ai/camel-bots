import type { PageTree } from "@shared/pages";

/**
 * The two example pages of docs/design/pages.md §1, as the compiler produces them (copied from the P1 snapshots in
 * tests/fixtures/pages/ so the mock does not depend on the compiler). The leaderboard's data: 0 week, 1 top; the
 * tickets': 0 stats, 1 openTickets.
 *
 * One change from the snapshot, in the tickets' list row: who opened a ticket and when are one line of text
 * ("by @mika · 25 minutes ago") where the snapshot has three Texts, which a row stacks. The mock's rows already hold
 * the @name, and the line's `relative` format leaves what is not a date as it is.
 *
 * Two more, so the examples read as a good page does: a ticket's button says what it closes ("Close ticket"), and the
 * leaderboard's "Reset this week" sits in a section that says what it does.
 */
export const LEADERBOARD_TREE = {
  "v": 1,
  "id": "index",
  "title": {
    "lit": "Leaderboard"
  },
  "access": "member",
  "refresh": "live",
  "data": [
    {
      "name": "week",
      "args": {}
    },
    {
      "name": "top",
      "args": {
        "limit": {
          "lit": 25
        }
      }
    }
  ],
  "methods": [
    "resetWeek"
  ],
  "configKeys": [
    "weekStart"
  ],
  "root": {
    "t": "Page",
    "p": {
      "title": {
        "lit": "Leaderboard"
      },
      "access": {
        "lit": "member"
      }
    },
    "c": [
      {
        "t": "Tabs",
        "p": {},
        "c": [
          {
            "t": "Tab",
            "p": {
              "title": {
                "lit": "This week"
              }
            },
            "c": [
              {
                "t": "Section",
                "p": {
                  "columns": {
                    "lit": 2
                  }
                },
                "c": [
                  {
                    "t": "Stat",
                    "p": {
                      "label": {
                        "lit": "Players"
                      },
                      "value": {
                        "data": 0,
                        "path": [
                          "players"
                        ]
                      },
                      "format": {
                        "lit": "number"
                      }
                    }
                  },
                  {
                    "t": "Stat",
                    "p": {
                      "label": {
                        "lit": "Points"
                      },
                      "value": {
                        "data": 0,
                        "path": [
                          "total"
                        ]
                      },
                      "format": {
                        "lit": "number"
                      },
                      "hint": {
                        "config": "weekStart"
                      }
                    }
                  }
                ]
              },
              {
                "t": "Table",
                "p": {
                  "of": {
                    "data": 1,
                    "path": []
                  },
                  "numbered": {
                    "lit": true
                  },
                  "empty": {
                    "lit": "No points yet"
                  },
                  "columns": {
                    "lit": [
                      {
                        "key": "user_id",
                        "label": "Player",
                        "format": "user"
                      },
                      {
                        "key": "points",
                        "label": "Points",
                        "format": "number",
                        "align": "end"
                      }
                    ]
                  }
                }
              },
              {
                "t": "Chart",
                "p": {
                  "of": {
                    "data": 0,
                    "path": [
                      "days"
                    ]
                  },
                  "kind": {
                    "lit": "bar"
                  },
                  "x": {
                    "lit": "day"
                  },
                  "y": {
                    "lit": "points"
                  },
                  "label": {
                    "lit": "Points per day"
                  }
                }
              }
            ]
          },
          {
            "t": "Tab",
            "p": {
              "title": {
                "lit": "Manage"
              }
            },
            "c": [
              { "t": "Section", "p": { "title": { "lit": "Weekly reset" }, "description": { "lit": "Clears every score in this server. It can't be undone." } }, "c": [
              {
                "t": "Button",
                "p": {
                  "action": {
                    "lit": "resetWeek"
                  },
                  "label": {
                    "lit": "Reset this week"
                  },
                  "tone": {
                    "lit": "danger"
                  },
                  "confirm": {
                    "lit": "Clear every score in this server?"
                  }
                }
              } ] },
              {
                "t": "Settings",
                "p": {}
              }
            ]
          }
        ]
      }
    ]
  },
  "sourceHash": "mock-leaderboard"
} as unknown as PageTree;

export const TICKETS_TREE = {
  "v": 1,
  "id": "index",
  "title": {
    "lit": "Tickets"
  },
  "access": "guildAdmin",
  "refresh": "live",
  "data": [
    {
      "name": "stats",
      "args": {}
    },
    {
      "name": "openTickets",
      "args": {}
    }
  ],
  "methods": [
    "close"
  ],
  "configKeys": [],
  "root": {
    "t": "Page",
    "p": {
      "title": {
        "lit": "Tickets"
      },
      "access": {
        "lit": "guildAdmin"
      }
    },
    "c": [
      {
        "t": "Section",
        "p": {
          "columns": {
            "lit": 3
          }
        },
        "c": [
          {
            "t": "Stat",
            "p": {
              "label": {
                "lit": "Open"
              },
              "value": {
                "data": 0,
                "path": [
                  "open"
                ]
              }
            }
          },
          {
            "t": "Stat",
            "p": {
              "label": {
                "lit": "Closed today"
              },
              "value": {
                "data": 0,
                "path": [
                  "closedToday"
                ]
              }
            }
          },
          {
            "t": "Stat",
            "p": {
              "label": {
                "lit": "Median time to close"
              },
              "value": {
                "data": 0,
                "path": [
                  "medianCloseMs"
                ]
              },
              "format": {
                "lit": "duration"
              }
            }
          }
        ]
      },
      {
        "t": "Section",
        "p": {
          "title": {
            "lit": "Open tickets"
          }
        },
        "c": [
          {
            "t": "List",
            "p": {
              "of": {
                "data": 1,
                "path": []
              },
              "empty": {
                "lit": "No open tickets"
              }
            },
            "row": {
              "t": "Section",
              "p": {},
              "c": [
                {
                  "t": "Text",
                  "p": {
                    "size": {
                      "lit": "md"
                    }
                  },
                  "c": [
                    {
                      "row": [
                        "title"
                      ]
                    }
                  ]
                },
                {
                  "t": "Text",
                  "p": {
                    "tone": {
                      "lit": "muted"
                    },
                    "format": {
                      "lit": "relative"
                    }
                  },
                  "c": [
                    {
                      "lit": "by "
                    },
                    {
                      "row": [
                        "user_id"
                      ]
                    },
                    {
                      "lit": " · "
                    },
                    {
                      "row": [
                        "opened_at"
                      ]
                    }
                  ]
                },
                {
                  "t": "Form",
                  "p": {
                    "action": {
                      "lit": "close"
                    },
                    "args": {
                      "args": {
                        "id": {
                          "row": [
                            "id"
                          ]
                        }
                      }
                    },
                    "submit": {
                      "lit": "Close ticket"
                    },
                    "confirm": {
                      "lit": "Close this ticket?"
                    }
                  },
                  "c": [
                    {
                      "t": "Field",
                      "p": {
                        "name": {
                          "lit": "reason"
                        },
                        "label": {
                          "lit": "Reason"
                        },
                        "type": {
                          "lit": "text"
                        }
                      }
                    }
                  ]
                }
              ]
            }
          }
        ]
      },
      {
        "t": "Section",
        "p": {
          "title": {
            "lit": "Settings"
          }
        },
        "c": [
          {
            "t": "Settings",
            "p": {}
          }
        ]
      }
    ]
  },
  "sourceHash": "mock-tickets"
} as unknown as PageTree;
